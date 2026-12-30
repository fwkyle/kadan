// kadan take — 하던 대화를 카단으로 옮길 때 이름·프로필·상위·모델을 자동으로 정하는 앞단(2026-12-11 [kyle] 글로벌 1차 발사).
// 옮기기 본체(runAdopt: 원장 adopt 사건·adoptions/ 폴더·첫 안내)는 그대로 두고, 그 앞에서 무엇을 넘길지만 정한다.
// 판정은 kadan super와 같은 planSuper 결과를 쓴다: 이 레포 슈퍼감독이 없으면 슈퍼감독으로, 하나 있으면 그 아래 감독으로 옮긴다.
// 확실하지 않으면(슈퍼감독 여럿·같은 이름 충돌·기록 폴더 안) 추측하지 않고 시작 전에 멈춘다(ADOPT_USAGE: 종료 코드 2, 비서 우편 없음).
import path from 'node:path';
import { ADOPT_HARNESSES, ADOPT_USAGE, SOLO_TAKE_HARNESSES, TAKE_PROFILES } from './adopt.mjs';
import { REASON_TEXT } from './commands/super.mjs';
import { canonicalRoleName, sessionName as roleSession } from './cli-basics.mjs';
import { workdirInsideHome, workdirInsideHomeMessage } from './cli-start-support.mjs';
import { PROFILE_ROLES, checkChoice, findBlocked, launchFor, runnerChoices } from './runner-settings.mjs';
import { assertArrivalModel, readArrivalSettings } from './solo-promote.mjs';
import { SOLO_PROFILE, soloNameRefusal, soloParentMessage } from './solo-guard.mjs';
import { soloLastFor } from './solo-last.mjs';
import { nextSoloName } from './solo-name.mjs';

const usageError = message => Object.assign(new Error(message), { code: ADOPT_USAGE });
// 자동 이름을 만들지 못한 두 경우의 이유 코드(오류의 reason 칸). kadan conductor가 문구가 아니라 이 값으로 가른다.
export const NAME_FAILURES = { used: 'names-used', unusable: 'name-unusable' };

// take가 받는 옵션. 이 밖의 옵션(오타·--dry-run·--as 등)은 조용히 무시하지 않고 시작 전에 거절한다.
// accept·status 하위 명령의 옵션(--summary)은 cmdTake가 이 검사 전에 처리한다.
// from: 자유 세션(solo)을 밖에서 승격할 때의 원본 역할 이름(solo-promote.mjs). 값·중복 지정 검사는 promoteRequest가 한다.
export const TAKE_FLAGS = ['model', 'profile', 'parent', 'resume', 'harness', 'effort', 'from',
  'hidden', 'no-prompt', 'inherit-mail', 'help'];
const TAKE_SWITCHES = ['hidden', 'no-prompt', 'inherit-mail', 'help'];
// 역할 이름은 세션 이름(kadan-<이름>)으로 바뀌어도 같은 글자여야 한다: 빈칸·앞뒤 하이픈·`-` 하나는 다른 이름이 되거나 비어 버린다.
const canonicalRole = name => typeof name === 'string' && name !== '' && canonicalRoleName(name) === name;

export const TAKE_USAGE = '사용법: kadan take [이름] [--model <모델>] [--profile conductor|super|solo] [--parent @user|<역할>] '
  + '[--resume <대화ID> --harness claude|codex|agy|omo] [--from <solo역할>] [--effort high] [--hidden] [--no-prompt] [--inherit-mail]';

// 살아 있는 슈퍼감독이 있는데 --profile super로 또 옮기려 할 때의 안내. 교대 명령 이름은 kyle 결정(ca85a4c9)으로 `kadan refresh`로 확정됐다.
export const SUPER_EXISTS_REFRESH_HINT = role =>
  `이 레포의 슈퍼감독 ${role}이(가) 이미 살아 있다 — 덮어쓰지 않고 멈춘다. `
  + `슈퍼감독을 새 세션으로 바꾸려면 \`kadan refresh\` 교대를 쓰고, 이 대화를 그 아래 감독으로 옮기려면 --profile 없이 \`kadan take\`를 친다`;

const roleOfStart = start => start.role ?? String(start.session).replace(/^kadan-/, '');
const repoOf = plan => path.basename(plan.root);
export const CONDUCTOR_NAME_LIMIT = 100;

// <레포>-감독, <레포>-감독-2, <레포>-감독-3 … 중 살아 있지 않고 원장 start 기록에도 없는 첫 이름.
const defaultSession = role => `kadan-${role}`;

export function nextUnusedConductorRole({ repo, entries = [], alive = () => false, sessionName = defaultSession }) {
  const used = new Set(entries.filter(e => e?.kind === 'start' && typeof e.role === 'string').map(e => e.role));
  for (let n = 1; n <= CONDUCTOR_NAME_LIMIT; n++) {
    const name = n === 1 ? `${repo}-감독` : `${repo}-감독-${n}`;
    if (!used.has(name) && !alive(sessionName(name))) return name;
  }
  throw Object.assign(usageError(`${repo}-감독 이름을 ${CONDUCTOR_NAME_LIMIT}개까지 모두 쓰고 있다 — 이름을 직접 적어라`),
    { reason: NAME_FAILURES.used, role: `${repo}-감독` });
}

function stopForPlan(plan, extra = '') {
  if (plan.action === 'multiple') {
    const list = plan.matches.map(s => `${roleOfStart(s)}(시작 폴더 ${s.cwd})`).join(', ');
    throw usageError(`이 레포(${plan.root})의 슈퍼감독이 ${plan.matches.length}개 살아 있어 어디에 붙일지 모른다: ${list}${extra}`);
  }
  const detail = plan.reason === 'other-root' && plan.otherCwd ? ` (시작 폴더 ${plan.otherCwd})` : '';
  if (plan.ended)
    throw usageError(`이 레포(${plan.root})에서 쓸 이름이 꺼져 있는 ${plan.session}과 겹친다 — ${REASON_TEXT[plan.reason] ?? plan.reason}${detail}. `
      + '옮기면 그 대화를 깨울 수 없게 되어 멈춘다 — kadan take <다른 이름>으로 이름을 직접 적어라');
  throw usageError(`같은 이름 ${plan.session}이 살아 있지만 이 레포(${plan.root})의 슈퍼감독으로 확인되지 않는다 — `
    + `${REASON_TEXT[plan.reason] ?? plan.reason}${detail}${extra}`);
}

// 옵션·이름의 모양만 본다(감독·슈퍼감독·자유 세션 공통). 돌려주는 값은 직접 준 이름(없으면 undefined). 실패는 모두 ADOPT_USAGE.
function checkTakeInput({ argv, flags }) {
  const unknown = Object.keys(flags).filter(name => !TAKE_FLAGS.includes(name));
  if (unknown.length)
    throw usageError(`take에서 쓸 수 없는 옵션: ${unknown.map(name => `--${name}`).join(', ')}. ${TAKE_USAGE}`);
  for (const name of TAKE_SWITCHES)
    if (flags[name] !== undefined && flags[name] !== true) throw usageError(`--${name}는 값 없는 옵션이다(한 번만, 값 없이)`);
  if (argv.length > 1) throw usageError(`이름은 하나만 준다. ${TAKE_USAGE}`);
  const named = argv[0];
  if (named !== undefined && (typeof named !== 'string' || !named || /\s/.test(named)))
    throw usageError(`이름에 빈칸을 쓸 수 없다. ${TAKE_USAGE}`);
  if (named !== undefined && !canonicalRole(named))
    throw usageError(`쓸 수 없는 이름: ${named} — 글자·숫자·_·-만 쓰고 -로 시작하거나 끝나지 않는다(예: 프로젝트-감독)`);
  if (typeof flags.parent === 'string' && /\s/.test(flags.parent))
    throw usageError(`--parent에 빈칸을 쓸 수 없다: ${JSON.stringify(flags.parent)}`);
  if (flags.profile !== undefined && (typeof flags.profile !== 'string' || !TAKE_PROFILES.includes(flags.profile)))
    throw usageError('--profile은 conductor(감독)·super(슈퍼감독)·solo(자유 세션) 중 하나다');
  if (flags.harness !== undefined && (typeof flags.harness !== 'string' || !ADOPT_HARNESSES.includes(flags.harness)))
    throw usageError(`--harness는 ${ADOPT_HARNESSES.join('·')} 중 하나다`);
  if (flags.effort !== undefined && (typeof flags.effort !== 'string' || !/^[a-z]+$/.test(flags.effort)))
    throw usageError('--effort는 영문 소문자 한 낱말이다(예: --effort high)');
  if (flags.parent !== undefined && (typeof flags.parent !== 'string' || !flags.parent.trim()))
    throw usageError('--parent에는 값이 필요하다(@user 또는 역할 이름)');
  if (flags.model !== undefined && (typeof flags.model !== 'string' || !flags.model.trim()))
    throw usageError('--model에는 값이 필요하다');
  return named;
}

// 사용자 입력과 planSuper 결과로 옮길 이름·프로필·상위를 정한다. 부작용 없음. 실패는 모두 ADOPT_USAGE.
export function planTake({ argv = [], flags = {}, plan, entries = [], alive = () => false, sessionName = defaultSession }) {
  const named = checkTakeInput({ argv, flags });
  // 자유 세션은 슈퍼감독 조회·상위가 없는 다른 길(resolveSoloTake)이다. 여기로 오면 감독으로 옮기지 않고 멈춘다.
  if (flags.profile === SOLO_PROFILE) throw usageError('--profile solo는 감독·슈퍼감독 자동 결정을 쓰지 않는다');
  if (!plan) throw usageError('이 폴더의 슈퍼감독 상태를 확인하지 못했다');
  if (plan.action === 'inside-home') throw usageError(plan.message);
  const target = chooseTakeTarget({ named, flags, plan, entries, alive, sessionName });
  // 자동으로 만든 이름(폴더 이름에서 온 <레포>-슈퍼감독·<레포>-감독)도 같은 규칙을 지켜야 한다.
  if (!canonicalRole(target.role))
    throw Object.assign(usageError(`이 폴더 이름으로 만든 역할 이름(${target.role})을 쓸 수 없다 — kadan take <이름>으로 이름을 직접 적어라`),
      { reason: NAME_FAILURES.unusable, role: target.role });
  return target;
}

function chooseTakeTarget({ named, flags, plan, entries, alive, sessionName }) {
  const conductorName = () => named ?? nextUnusedConductorRole({ repo: repoOf(plan), entries, alive, sessionName });
  const superStart = () => ({ role: named ?? plan.role, profile: 'super', parent: flags.parent ?? '@user' });
  // 폴더 이름을 정규화한 이름이 꺼진 남의 역할과 겹친 경우(planSuper): 살아 있는 슈퍼감독은 없으므로, 그 이름을 쓸 때만 멈추고 나머지는 start와 같다.
  if (plan.action === 'conflict' && plan.ended) {
    if (named === undefined ? flags.profile !== 'conductor' : sessionName(named) === plan.session) stopForPlan(plan);
    plan = { ...plan, action: 'start' };
  }

  if (flags.profile === 'super') {
    if (plan.action === 'attach') throw usageError(SUPER_EXISTS_REFRESH_HINT(roleOfStart(plan.target)));
    if (plan.action !== 'start') stopForPlan(plan);
    return superStart();
  }
  if (flags.profile === 'conductor') {
    if (flags.parent !== undefined) return { role: conductorName(), profile: 'conductor', parent: flags.parent };
    if (plan.action === 'attach')
      return { role: conductorName(), profile: 'conductor', parent: roleOfStart(plan.target) };
    if (plan.action === 'start') return { role: conductorName(), profile: 'conductor', parent: '@user' };
    stopForPlan(plan, ' — 상위를 --parent <역할>로 직접 적어라');
  }
  // --profile 생략: 슈퍼감독이 없으면 슈퍼감독으로, 하나 있으면 그 아래 감독으로.
  if (plan.action === 'start') return superStart();
  if (plan.action === 'attach')
    return { role: conductorName(), profile: 'conductor', parent: flags.parent ?? roleOfStart(plan.target) };
  return stopForPlan(plan, ' — --profile과 --parent를 직접 적어라');
}

// 옮길 대화를 정한다(runAdopt와 같은 규칙). 지정한 실행기와 다른 대화는 자동 감지로도 열지 않는다.
export function takeConversation({ flags = {}, env = process.env, detect }) {
  const harness = flags.harness;
  // 값을 빠뜨렸거나(true) 두 번 적은(배열) --resume을 생략으로 읽으면 지금 대화를 대신 옮긴다. 감지 전에 거절한다.
  if (flags.resume !== undefined && (typeof flags.resume !== 'string' || !flags.resume.trim()))
    throw usageError('--resume에는 대화 ID 하나가 필요하다(값을 빠뜨리거나 두 번 적지 않는다)');
  let conversation = typeof flags.resume === 'string'
    ? { harness: harness ?? 'claude', id: flags.resume }
    : detect(env, harness);
  if (conversation && harness && conversation.harness !== harness) conversation = null;
  if (!conversation && ['codex', 'omo'].includes(harness))
    throw usageError(`--harness ${harness}는 지금 대화 ID를 알 수 없다 — --resume <대화ID>를 함께 줘라`);
  if (!conversation)
    throw usageError('옮길 대화를 모른다 — Claude Code·Codex·agy 안에서 실행하거나 --resume <대화ID> --harness codex|agy|omo로 알려 줘라(Claude Code와 Codex가 함께 보이면 --harness claude 또는 codex로 고른다)');
  return conversation;
}

// --model 생략 시 실행 모델 설정의 그 프로필 기본값을 채운다. 설정이 지금 대화와 다른 실행기를 가리키면 넘기지 않고 멈춘다.
// --model을 직접 주면 도착 역할의 차단만 승격과 같은 함수로 확인하고(TODO:KDN-TODO-817) 입력 그대로 넘긴다. 등록 여부는 보지 않는다.
// 설정을 읽지 못하면 --model을 줘도 차단을 확인할 수 없으므로 둘 다 멈춘다. 돌려주는 값: {model, effort?} — effort는 채울 때만 있다.
export function takeModel({ flags = {}, conversation, profile, readSettings }) {
  const settings = readArrivalSettings(readSettings);
  if (flags.model !== undefined) {
    assertArrivalModel(settings, profile, flags.model);
    return { model: flags.model };
  }
  const hint = '--model <모델>로 직접 적어라';
  if (!settings) throw usageError(`실행 모델 설정이 없어 ${profile} 기본 모델을 모른다 — ${hint}(또는 kadan runners init)`);
  let launch;
  try { launch = launchFor(settings, profile); }
  catch (error) { throw usageError(`실행 모델 설정에서 ${profile} 값을 읽지 못했다(${error.message}) — ${hint}`); }
  if (!launch?.model) throw usageError(`실행 모델 설정에 ${profile} 기본 모델이 없다 — ${hint}`);
  const blocked = findBlocked(settings, launch.role ?? PROFILE_ROLES[profile], launch.model);
  if (blocked) throw usageError(`실행 모델 설정의 ${profile} 기본 모델 ${launch.model}은(는) 막혀 있다(${blocked.reason}) — ${hint}`);
  if (launch.runner !== conversation.harness) {
    throw usageError(`실행 모델 설정의 ${profile} 기본값은 ${launch.runner} · ${launch.model}인데 지금 대화는 ${conversation.harness}다 — `
      + `다른 실행기의 모델을 넘기지 않는다. ${hint}`);
  }
  const fillEffort = flags.effort === undefined && conversation.effort === undefined
    && launch.effort && conversation.harness !== 'omo';
  return { model: launch.model, ...(fillEffort ? { effort: launch.effort } : {}) };
}

// ---- kadan take --profile solo: 카단 밖 대화를 자유 세션으로 들이기 ----
// 방향은 카단 밖 → solo 하나다. 부른 쪽이 이미 카단 역할이면(solo 포함) 받지 않는다: 조직 역할이 규칙을 벗는 길이 되지 않게 한다.
// 원본을 카단 역할로 가리키는 --from도 같은 이유로 받지 않는다. 승격 판정(promoteRequest)·슈퍼감독 조회(planSuper)보다 먼저 부른다.
// caller: 부른 쪽 역할(KADAN_ROLE). entries: take가 이미 읽은 원장(추가 읽기 없음).
export function assertSoloTakeAllowed({ flags = {}, caller, entries = [] }) {
  if (flags.from !== undefined)
    throw usageError('--from과 --profile solo는 같이 줄 수 없다 — --from은 자유 세션을 감독·슈퍼감독으로 올릴 때만 쓴다');
  if (flags.parent !== undefined) throw usageError(soloParentMessage);
  if (!caller) return;
  const profile = entries.filter(e => e?.kind === 'start' && e.session === roleSession(caller)).at(-1)?.roleProfile;
  if (profile === SOLO_PROFILE)
    throw usageError(`${caller}은(는) 이미 자유 세션(solo)이다 — --profile solo로 다시 들이지 않는다. 감독으로 올리려면 --profile solo 없이 kadan take를 쳐라`);
  if (profile)
    throw usageError(`카단 역할 ${caller}(${profile}) 안에서는 자유 세션으로 들이지 않는다 — --profile solo는 카단 밖의 대화만 받는다. 새 자유 세션은 kadan solo로 연다`);
}

const SOLO_NAME_HINT = 'kadan take <이름> --profile solo로 이름을 직접 적어라';
// 이름만 정한다. 상위는 없다(관계표에 올리지 않는다). records(): 이름 검사에 쓸 {hierarchy, cards, works}를 한 번 읽는 함수.
// 읽지 못하면 이름이 비어 있다고 보지 않고 멈춘다(kadan solo·cmdStart와 같은 태도).
function soloTakeRole({ named, cwd, home, entries, alive, sessionName, records }) {
  const inside = workdirInsideHome(cwd, home);
  if (inside) throw usageError(workdirInsideHomeMessage(inside));
  let found;
  try { found = records(); }
  catch (error) { throw usageError(`자유 세션(solo) 이름을 확인할 기록을 읽지 못했다(${error.message}) — 고친 뒤 다시 쳐라`); }
  if (named === undefined) {
    try { return nextSoloName({ cwd, home, entries, ...found, alive, nameHint: SOLO_NAME_HINT }); }
    catch (error) { throw usageError(error.message); }
  }
  const refused = soloNameRefusal({ role: named, entries, ...found });
  if (refused) throw usageError(refused);
  if (alive(sessionName(named))) throw usageError(`이미 살아 있음: ${sessionName(named)} — 다른 이름을 쓰거나 이름을 빼라`);
  return named;
}

// 띄울 모델·강도를 지금 설정으로 검사한다. 자리가 없는 세션이라 역할 이름 없이(null) 묻는다: 전역 차단과 그 일부만 푼 차단(fromGlobal)이 걸린다.
// 강도를 모르면(--model만 준 codex 등) 목록·차단만 본다. 설정이 없으면 확인할 수 없으므로 멈춘다(kadan solo와 같다).
// 고를 때 한 번, 세션을 만들기 바로 앞에서 한 번 더 부른다(cmdTake) — 그 사이에 설정이 바뀔 수 있다.
export function assertSoloTakeChoice({ runner, model, effort, readSettings, choiceOptions }) {
  let settings;
  try { settings = readSettings?.(); }
  catch (error) { throw usageError(`실행 모델 설정을 읽지 못했다(${error.message}) — 쓸 수 있는 모델인지 확인할 수 없어 멈춘다`); }
  if (!settings) throw usageError('실행 모델 설정이 없어 쓸 수 있는 모델인지 확인할 수 없다 — kadan runners init 먼저');
  try {
    if (effort !== undefined) { checkChoice(settings, null, { runner, model, effort }, choiceOptions); return; }
    if (!runnerChoices(settings, runner, choiceOptions).has(model)) throw new Error(`${runner}에서 고를 수 없는 모델: ${model}`);
    const blocked = findBlocked(settings, null, model);
    if (blocked) throw new Error(`정책으로 막은 모델: ${model} — ${blocked.reason}`);
  } catch (error) {
    throw usageError(`${[runner, model, effort].filter(Boolean).join(' · ')}로 들일 수 없다(${error.message}) — --model <모델>`
      + `${effort === undefined ? '' : '·--effort <강도>'}로 쓸 수 있는 값을 직접 적어라`);
  }
}

// --model 생략 시 kadan solo의 직전 선택에서 같은 실행기의 값을 쓴다(실행 모델 설정에는 solo 자리가 없다). 직전 선택은 읽기만 한다.
// 강도는 --effort → 대화가 스스로 밝힌 값(Claude Code) → 직전 선택 순이다. 앞의 둘은 runAdopt가 이미 쓰므로 마지막일 때만 채워 돌려준다.
export function soloTakeModel({ flags = {}, conversation, readSettings, readLast, choiceOptions }) {
  const runner = conversation.harness;
  let model = flags.model, lastEffort;
  if (model === undefined) {
    const last = soloLastFor(readLast?.() ?? null, runner);
    if (!last) throw usageError(`${runner} 자유 세션으로 마지막에 고른 모델이 없다 — --model <모델>로 직접 적어라`);
    model = last.model;
    lastEffort = last.effort ?? undefined;
  }
  const own = flags.effort ?? conversation.effort;
  assertSoloTakeChoice({ runner, model, effort: own ?? lastEffort, readSettings, choiceOptions });
  return { model, ...(own === undefined && lastEffort !== undefined ? { effort: lastEffort } : {}) };
}

function assertSoloHarness(harness) {
  if (harness === undefined || SOLO_TAKE_HARNESSES.includes(harness)) return;
  throw usageError(`${harness} 대화는 자유 세션으로 들이지 않는다 — 대화 복제나 인수 확인이 없어 --profile solo는 ${SOLO_TAKE_HARNESSES.join('·')}만 지원한다. `
    + `새로 열려면 kadan solo ${harness}`);
}

// solo: {cwd, home, records, readLast}. planTake·takeModel 대신 쓰는 길이라 plan(슈퍼감독 조회)을 받지 않는다. 돌려주는 flags에 parent가 없다.
function resolveSoloTake({ argv, flags, entries, alive, sessionName, env, detect, readSettings, solo }) {
  const named = checkTakeInput({ argv, flags });
  assertSoloTakeAllowed({ flags, caller: env?.KADAN_ROLE, entries });
  assertSoloHarness(flags.harness);
  const conversation = takeConversation({ flags, env, detect });
  assertSoloHarness(conversation.harness);
  const role = soloTakeRole({ named, entries, alive, sessionName, ...solo });
  return { role, conversation, autoNamed: named === undefined,
    flags: { ...flags, ...soloTakeModel({ flags, conversation, readSettings, readLast: solo.readLast }) } };
}

// 위 셋을 이어 runAdopt에 넘길 이름·옵션을 만든다. 실패는 모두 ADOPT_USAGE(시작 전).
// take가 실패해 비서에게 확인을 부탁할 때 "새 감독" 칸에 적을 이름. accept는 부른 쪽이 새 감독이다(argv[0]은 하위 명령 이름이라
// role에 뜻이 없다). 그 밖에는 이번 take가 정한 새 감독 이름이 먼저다 — 역할 창 안에서 승격을 시작해도(자유 세션 안의 kadan take,
// 비서·감독 창의 --from) 부른 쪽을 새 감독으로 적지 않는다.
export const takeNoticeRole = ({ sub, role, caller }) => (sub === 'accept' ? caller || role : role || caller);

// promote(자유 세션 승격일 때만): 이름·프로필을 정한 뒤 부르는 함수 묶음 {fix(), model({source, profile, fallback})}.
//   대화는 감지·--resume이 아니라 원본 solo의 pane이 연 대화로 정하고, 모델은 원본 명령의 값을 기본으로 한다(solo-promote.mjs).
// solo: --profile solo일 때만 쓴다(resolveSoloTake). 이때 plan·promote는 보지 않는다.
export function resolveTake({ argv = [], flags = {}, plan, entries, alive, sessionName = defaultSession, env, detect, readSettings,
  promote = null, solo = null }) {
  if (flags.profile === SOLO_PROFILE) return resolveSoloTake({ argv, flags, entries, alive, sessionName, env, detect, readSettings, solo });
  const { role, profile, parent } = planTake({ argv, flags, plan, entries, alive, sessionName });
  const source = promote ? promote.fix() : null;
  const conversation = source ? source.soloSource.conversation : takeConversation({ flags, env, detect });
  const { model, effort } = source
    ? promote.model({ source, profile, fallback: () => takeModel({ flags, conversation, profile, readSettings }) })
    : takeModel({ flags, conversation, profile, readSettings });
  return { role, conversation, ...(source ? { source } : {}),
    flags: { ...flags, profile, parent, model, ...(effort !== undefined ? { effort } : {}) } };
}
