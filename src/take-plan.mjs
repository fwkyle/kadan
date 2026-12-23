// kadan take — 하던 대화를 카단으로 옮길 때 이름·프로필·상위·모델을 자동으로 정하는 앞단(2026-12-11 [kyle] 글로벌 1차 발사).
// 옮기기 본체(runAdopt: 원장 adopt 사건·adoptions/ 폴더·첫 안내)는 그대로 두고, 그 앞에서 무엇을 넘길지만 정한다.
// 판정은 kadan super와 같은 planSuper 결과를 쓴다: 이 레포 슈퍼감독이 없으면 슈퍼감독으로, 하나 있으면 그 아래 감독으로 옮긴다.
// 확실하지 않으면(슈퍼감독 여럿·같은 이름 충돌·기록 폴더 안) 추측하지 않고 시작 전에 멈춘다(ADOPT_USAGE: 종료 코드 2, 비서 우편 없음).
import path from 'node:path';
import { ADOPT_HARNESSES, ADOPT_PROFILES, ADOPT_USAGE } from './adopt.mjs';
import { REASON_TEXT } from './commands/super.mjs';
import { canonicalRoleName } from './cli-basics.mjs';
import { PROFILE_ROLES, findBlocked, launchFor } from './runner-settings.mjs';

const usageError = message => Object.assign(new Error(message), { code: ADOPT_USAGE });

// take가 받는 옵션. 이 밖의 옵션(오타·--dry-run·--as 등)은 조용히 무시하지 않고 시작 전에 거절한다.
// accept·status 하위 명령의 옵션(--summary)은 cmdTake가 이 검사 전에 처리한다.
// from: 자유 세션(solo)을 밖에서 승격할 때의 원본 역할 이름(solo-promote.mjs). 값·중복 지정 검사는 promoteRequest가 한다.
export const TAKE_FLAGS = ['model', 'profile', 'parent', 'resume', 'harness', 'effort', 'from',
  'hidden', 'no-prompt', 'inherit-mail', 'help'];
const TAKE_SWITCHES = ['hidden', 'no-prompt', 'inherit-mail', 'help'];
// 역할 이름은 세션 이름(kadan-<이름>)으로 바뀌어도 같은 글자여야 한다: 빈칸·앞뒤 하이픈·`-` 하나는 다른 이름이 되거나 비어 버린다.
const canonicalRole = name => typeof name === 'string' && name !== '' && canonicalRoleName(name) === name;

export const TAKE_USAGE = '사용법: kadan take [이름] [--model <모델>] [--profile conductor|super] [--parent @user|<역할>] '
  + '[--resume <대화ID> --harness claude|codex|agy|omo] [--from <solo역할>] [--effort high] [--hidden] [--no-prompt] [--inherit-mail]';

// 살아 있는 슈퍼감독이 있는데 --profile super로 또 옮기려 할 때의 안내. 교대 명령 이름은 kyle 결정(ca85a4c9)으로 `kadan refresh`로 확정됐다.
export const SUPER_EXISTS_REFRESH_HINT = role =>
  `이 레포의 슈퍼감독 ${role}이(가) 이미 살아 있다 — 덮어쓰지 않고 멈춘다. `
  + `슈퍼감독을 새 세션으로 바꾸려면 \`kadan refresh\` 교대를 쓰고, 이 대화를 그 아래 감독으로 옮기려면 --profile 없이 \`kadan take\`를 친다`;

const roleOfStart = start => start.role ?? String(start.session).replace(/^kadan-/, '');
const repoOf = plan => path.basename(plan.root);
const CONDUCTOR_NAME_LIMIT = 100;

// <레포>-감독, <레포>-감독-2, <레포>-감독-3 … 중 살아 있지 않고 원장 start 기록에도 없는 첫 이름.
const defaultSession = role => `kadan-${role}`;

export function nextUnusedConductorRole({ repo, entries = [], alive = () => false, sessionName = defaultSession }) {
  const used = new Set(entries.filter(e => e?.kind === 'start' && typeof e.role === 'string').map(e => e.role));
  for (let n = 1; n <= CONDUCTOR_NAME_LIMIT; n++) {
    const name = n === 1 ? `${repo}-감독` : `${repo}-감독-${n}`;
    if (!used.has(name) && !alive(sessionName(name))) return name;
  }
  throw usageError(`${repo}-감독 이름을 ${CONDUCTOR_NAME_LIMIT}개까지 모두 쓰고 있다 — 이름을 직접 적어라`);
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

// 사용자 입력과 planSuper 결과로 옮길 이름·프로필·상위를 정한다. 부작용 없음. 실패는 모두 ADOPT_USAGE.
export function planTake({ argv = [], flags = {}, plan, entries = [], alive = () => false, sessionName = defaultSession }) {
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
  if (flags.profile !== undefined && (typeof flags.profile !== 'string' || !ADOPT_PROFILES.includes(flags.profile)))
    throw usageError('--profile은 conductor(감독) 또는 super(슈퍼감독)다');
  if (flags.harness !== undefined && (typeof flags.harness !== 'string' || !ADOPT_HARNESSES.includes(flags.harness)))
    throw usageError(`--harness는 ${ADOPT_HARNESSES.join('·')} 중 하나다`);
  if (flags.effort !== undefined && (typeof flags.effort !== 'string' || !/^[a-z]+$/.test(flags.effort)))
    throw usageError('--effort는 영문 소문자 한 낱말이다(예: --effort high)');
  if (flags.parent !== undefined && (typeof flags.parent !== 'string' || !flags.parent.trim()))
    throw usageError('--parent에는 값이 필요하다(@user 또는 역할 이름)');
  if (flags.model !== undefined && (typeof flags.model !== 'string' || !flags.model.trim()))
    throw usageError('--model에는 값이 필요하다');
  if (!plan) throw usageError('이 폴더의 슈퍼감독 상태를 확인하지 못했다');
  if (plan.action === 'inside-home') throw usageError(plan.message);
  const target = chooseTakeTarget({ named, flags, plan, entries, alive, sessionName });
  // 자동으로 만든 이름(폴더 이름에서 온 <레포>-슈퍼감독·<레포>-감독)도 같은 규칙을 지켜야 한다.
  if (!canonicalRole(target.role))
    throw usageError(`이 폴더 이름으로 만든 역할 이름(${target.role})을 쓸 수 없다 — kadan take <이름>으로 이름을 직접 적어라`);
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
    throw usageError('옮길 대화를 모른다 — Claude Code·agy 안에서 실행하거나 --resume <대화ID> --harness codex|agy|omo로 알려 줘라');
  return conversation;
}

// --model 생략 시 실행 모델 설정의 그 프로필 기본값을 채운다. 설정이 지금 대화와 다른 실행기를 가리키면 넘기지 않고 멈춘다.
// 돌려주는 값: {model, effort?} — effort는 채울 때만 있다.
export function takeModel({ flags = {}, conversation, profile, readSettings }) {
  if (flags.model !== undefined) return { model: flags.model };
  const hint = '--model <모델>로 직접 적어라';
  let settings;
  try { settings = readSettings?.(); } catch (error) { throw usageError(`실행 모델 설정을 읽지 못했다(${error.message}) — ${hint}`); }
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

// 위 셋을 이어 runAdopt에 넘길 이름·옵션을 만든다. 실패는 모두 ADOPT_USAGE(시작 전).
// take가 실패해 비서에게 확인을 부탁할 때 "새 감독" 칸에 적을 이름. accept는 부른 쪽이 새 감독이다(argv[0]은 하위 명령 이름이라
// role에 뜻이 없다). 그 밖에는 이번 take가 정한 새 감독 이름이 먼저다 — 역할 창 안에서 승격을 시작해도(자유 세션 안의 kadan take,
// 비서·감독 창의 --from) 부른 쪽을 새 감독으로 적지 않는다.
export const takeNoticeRole = ({ sub, role, caller }) => (sub === 'accept' ? caller || role : role || caller);

// promote(자유 세션 승격일 때만): 이름·프로필을 정한 뒤 부르는 함수 묶음 {fix(), model({source, profile, fallback})}.
//   대화는 감지·--resume이 아니라 원본 solo의 pane이 연 대화로 정하고, 모델은 원본 명령의 값을 기본으로 한다(solo-promote.mjs).
export function resolveTake({ argv, flags = {}, plan, entries, alive, sessionName, env, detect, readSettings, promote = null }) {
  const { role, profile, parent } = planTake({ argv, flags, plan, entries, alive, sessionName });
  const source = promote ? promote.fix() : null;
  const conversation = source ? source.soloSource.conversation : takeConversation({ flags, env, detect });
  const { model, effort } = source
    ? promote.model({ source, profile, fallback: () => takeModel({ flags, conversation, profile, readSettings }) })
    : takeModel({ flags, conversation, profile, readSettings });
  return { role, conversation, ...(source ? { source } : {}),
    flags: { ...flags, profile, parent, model, ...(effort !== undefined ? { effort } : {}) } };
}
