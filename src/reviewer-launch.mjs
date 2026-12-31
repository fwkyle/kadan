// 실제 작업자 세대를 기준으로 검수자 후보를 고른다. 발령 입구의 검사는 바꾸지 않는다.
import {inspectCardSendIdentity, launchIdentityOf} from './ai-identity.mjs';
import {boardFromRole} from './board.mjs';
import {dutyHead} from './cli-family.mjs';
import {checkChoice, fillLaunchCommand, launchFor, launchForFallback, modelFamily} from './runner-settings.mjs';
import {launchAs} from './start-as.mjs';
import {withoutLateStops} from './lifecycle-tail.mjs';
import {watchEntries} from './watch-ledger-handle.mjs';

// 작업자의 지금 세대 실제 명령에서 읽은 모델·계열과 작업자가 고정한 프리셋. 프리셋 후보를 훑는 길(reviewerLaunch)과
// 추가 검수자 목록 길(reviewerLaunchExtra)이 같이 쓴다.
function workerBasis({settings, entries, workerRole, workerSession, currentPid, explicitPreset}) {
  const identity = inspectCardSendIdentity({entries, session: workerSession, currentPid});
  if (!identity.ok) throw new Error(`검수자 시작 거절: 작업자 실행 모델 확인 실패 — ${identity.message}`);
  const family = modelFamily(identity.model, settings?.families);
  if (!family) throw new Error(`검수자 시작 거절: 작업자 ${identity.model}의 계열을 모른다`);
  const workerPinned = identity.launch.compareMode
    ? identity.launch.settingsPreset
    : identity.launch.presetSource && identity.launch.settingsPreset ? identity.launch.settingsPreset : null;
  if (explicitPreset && workerPinned && explicitPreset !== workerPinned) {
    throw new Error(`검수자 시작 거절: 지정 프리셋(${explicitPreset})이 작업자 ${workerRole}의 프리셋(${workerPinned})과 다르다`);
  }
  return {identity, family, workerPinned};
}

const usedBy = role => `같은 판 검수자(${role})가 이미 사용 중`;

// 후보 하나를 작업자 기준으로 훑는다. 통과하면 {parsed, other}, 건너뛰면 {why}.
// usedModels(모델 → 역할)를 주면 같은 판의 다른 검수자가 이미 쓰는 모델도 건너뛴다(추가 검수자 길).
function screenCandidate(settings, candidate, family, usedModels = null) {
  // 설정의 model뿐 아니라 실제 명령에서도 같은 모델이 읽혀야 한다.
  const parsed = launchIdentityOf(candidate.cmd);
  const other = parsed.ok && modelFamily(parsed.model, settings.families);
  if (!other || other === family || parsed.model !== candidate.model) {
    // 명령에 박힌 모델이 설정과 다르면 계열 비교보다 먼저 그 원인을 적는다.
    return {why: parsed.ok && parsed.model !== candidate.model ? '명령·설정 모델 다름'
      : other === family ? '작업자와 같은 계열' : '명령·계열 확인 불가'};
  }
  try { checkChoice(settings, 'reviewer', candidate); }
  catch (error) { return {why: error.message}; }
  const user = usedModels?.get(parsed.model);
  if (user !== undefined) return {why: usedBy(user)};
  return {parsed, other};
}

// reservedModels(모델 → 역할): 지금 함께 뜨고 있는 둘째 이상 검수자가 예약한 모델. 다른 후보가 있으면 피하고, 없으면 거절하지 않고 앞선
// 후보를 그대로 쓴다. 비교 모드 작업자의 검수자는 비교 프리셋 1순위여야 귀속이 남으므로 피하지 않는다.
export function reviewerLaunch({settings, entries, workerRole, workerSession, currentPid, preset: explicitPreset, reservedModels = null}) {
  const {identity, family, workerPinned} = workerBasis({settings, entries, workerRole, workerSession, currentPid, explicitPreset});
  const presetName = explicitPreset ?? workerPinned ?? settings?.activePreset;
  const preset = presetName && settings?.presets && Object.hasOwn(settings.presets, presetName)
    ? settings.presets[presetName] : null;
  if (!preset) {
    if (explicitPreset || workerPinned) throw new Error(`검수자 시작 거절: 없는 프리셋: ${presetName}`);
    throw new Error('검수자 시작 거절: 검수자 1순위 설정이 없다');
  }
  if (!preset.roles.reviewer) throw new Error('검수자 시작 거절: 검수자 1순위 설정이 없다');
  const inheritedFromWorker = !explicitPreset && !identity.launch.compareMode
    && Boolean(identity.launch.presetSource && workerPinned);
  const candidates = [preset.roles.reviewer, ...(preset.fallback?.reviewer ?? [])];
  const skipped = [];
  let taken = null;
  for (const [index, value] of candidates.entries()) {
    let candidate;
    try {
      candidate = index === 0 ? launchFor(settings, 'reviewer', presetName)
        : launchForFallback(settings, 'reviewer', index, presetName);
    } catch (error) { skipped.push(`${value.model}: ${error.message}`); continue; }
    const {parsed, other, why} = screenCandidate(settings, candidate, family);
    if (why) { skipped.push(`${candidate.model}: ${why}`); continue; }
    const selection = {
      ...candidate,
      ...(identity.launch.compareMode && !explicitPreset && index === 0
        ? {compareMode: true, pickId: identity.launch.pickId} : {}),
      ...(inheritedFromWorker ? {
        presetSource: 'review-for',
        ...(identity.launch.presetWorkKey ? {presetWorkKey: identity.launch.presetWorkKey} : {}),
      } : {}),
      reviewFor: {role: workerRole, session: workerSession, panePid: String(currentPid),
        model: identity.model, family, reviewerModel: parsed.model, reviewerFamily: other,
        reason: `작업자 ${identity.model}(${family})와 다른 계열 ${other} 선택`, skipped},
    };
    const user = identity.launch.compareMode ? undefined : reservedModels?.get(parsed.model);
    if (user === undefined) return selection;
    taken ??= {...selection, reviewFor: {...selection.reviewFor, skipped: [...skipped]}};
    skipped.push(`${candidate.model}: ${usedBy(user)}`);
  }
  if (taken) return taken;
  throw new Error(`검수자 시작 거절: 작업자 ${identity.model}(${family})에 맞는 다른 계열 검수자 없음 — ${skipped.join('; ')}`);
}

// 둘째 이상 검수자 이름(`<판>-검수자-2`, `-reviewer-3` …). 첫 검수자(`-검수자`, `-검수자-1`)는 프리셋 값을 쓴다.
const EXTRA_REVIEWER_ROLE = /(?:^|-)(?:검수자|reviewer)-(?:[2-9]|[1-9]\d+)$/iu;
export const isExtraReviewerRole = role => typeof role === 'string' && EXTRA_REVIEWER_ROLE.test(role);

// 판 이름: 한글 직무어(감독·작업자·검수자·비서)가 있으면 boardFromRole 그대로, 영문 `-reviewer`·`-worker`(+`-N`) 꼬리면 그 앞이다.
// boardFromRole은 영문 `q-reviewer-2`를 `q-reviewer`로 잘라 `q-reviewer`(`q`)와 판이 갈린다 — src/board.mjs는 건드리지 않고 여기서 맞춘다.
const EN_DUTY_TAIL = /^(.+)-(?:reviewer|worker)(?:-\d+)?$/iu;
export function reviewerBoard(role) {
  if (typeof role !== 'string') return null;
  if (!/감독|작업자|검수자|비서/u.test(role)) {
    const tail = EN_DUTY_TAIL.exec(role);
    if (tail) return tail[1];
  }
  return boardFromRole(role);
}

// 같은 판(또는 같은 작업자를 검수하는) 활성 검수자가 쓰는 모델: Map(모델 → 역할).
// entries의 start·stop만 세션별로 묶어 마지막 stop 뒤 세대를 본다 — 마지막 수명 사건이 start인 세션만 활성이다. 새 읽기는 없다.
// identityOf(session, 그 세대의 start 목록) → {model, launch} | null 이 세션의 지금 실제 모델을 정한다(호출부가 생존·PID 확인 방식을 고른다).
// 자기 자신(selfRole)·검수자가 아닌 세션(프로필 reviewer 또는 직무 '검수자'가 아닌 것)·다른 판이면서 다른 작업자의 검수자는 뺀다.
// 다른 판이고 이 작업자를 검수한 기록도 없는 세션은 identityOf(바닥 PID 조회)를 부르기 전에 건너뛴다 — 다른 판 검수자가 많아도 바닥 호출은 없다.
export function activeReviewerModels({entries, selfRole, board, workerRole, identityOf}) {
  const generations = new Map();
  // 감시 수집 손잡이면 start·stop만 호출 동안 읽는다. 원장이 10배면 그 두 종류의 건수만큼이다(주기마다 부르지 않는다).
  for (const entry of withoutLateStops(watchEntries(entries, ['start', 'stop']) ?? [])) {
    if ((entry?.kind !== 'start' && entry?.kind !== 'stop') || typeof entry.session !== 'string') continue;
    if (entry.kind === 'stop') generations.delete(entry.session);
    else (generations.get(entry.session) ?? generations.set(entry.session, []).get(entry.session)).push(entry);
  }
  const used = new Map();
  for (const [session, generation] of generations) {
    const role = generation.findLast(entry => typeof entry.role === 'string')?.role ?? session.replace(/^kadan-/u, '');
    if (role === selfRole) continue;
    if (!generation.some(entry => entry.roleProfile === 'reviewer') && dutyHead(role) !== '검수자') continue;
    const sameBoard = Boolean(board) && reviewerBoard(role) === board;
    if (!sameBoard && !(Boolean(workerRole) && generation.some(entry => entry.reviewFor?.role === workerRole))) continue;
    const identity = identityOf(session, generation);
    if (!identity?.model) continue;
    if (sameBoard || identity.launch?.reviewFor?.role === workerRole) used.set(identity.model, used.get(identity.model) ?? role);
  }
  return used;
}

// 한도 교대 안내(감시기, 원장 읽기만)용: 바닥을 부르지 않고 마지막 start의 실제 명령에서 모델을 읽는다.
export const ledgerIdentityOf = (_session, generation) => {
  const launch = generation.findLast(entry => typeof entry.cmd === 'string' && entry.cmd.trim());
  const read = launch ? launchIdentityOf(launch.cmd) : null;
  return read?.ok && read.model ? {model: read.model, launch} : null;
};

// start용: 바닥 세션 목록을 한 번 읽어 생존을 보고(못 읽으면 세션마다 묻는다), 살아 있으면 지금 pane PID와 같은 세대의 명령에서 모델을 읽는다.
export function floorIdentityOf(floor) {
  let alive = session => floor.alive(session);
  if (typeof floor.list === 'function') {
    try {
      const live = new Set(floor.list({strict: true}).filter(item => item.alive !== false).map(item => item.session));
      alive = session => live.has(session);
    } catch { /* 목록을 못 읽으면 세션마다 묻는다 */ }
  }
  return (session, generation) => {
    if (!alive(session)) return null;
    const found = inspectCardSendIdentity({entries: generation, session, currentPid: floor.pid(session)});
    return found.ok ? found : null;
  };
}

// 재시작·다시 열기가 새 시작 기록에 이어 적는 칸: 추가 검수자 목록에서 뜬 세션이 모델을 바꾸지 않고 다시 뜰 때만 목록 번호와 검수 대상을 잇는다.
// 다시 만든 명령의 모델이 옛 시작 명령의 모델과 다르면(설정값으로 바꾼 재시작 등) 아무것도 잇지 않는다 — 그 세션은 목록 항목이 아니다.
export function extraReviewerCarryCells(start, relaunched) {
  if (!Number.isInteger(start?.extraReviewerIndex) || typeof start.cmd !== 'string') return {};
  const before = launchIdentityOf(start.cmd), after = typeof relaunched === 'string' ? launchIdentityOf(relaunched) : relaunched;
  if (!before.ok || !after?.ok || before.harness !== after.harness || before.model !== after.model) return {};
  return {extraReviewerIndex: start.extraReviewerIndex, ...(start.reviewFor ? {reviewFor: start.reviewFor} : {})};
}

// `--for <작업자>`로 둘째 이상 검수자를 `--as` 없이 띄울 때(2026-12-10 [kyle]): 설정의 추가 검수자 목록(extraReviewers)을 앞에서부터 훑어
// 작업자와 다른 계열이고 같은 판 검수자가 아직 안 쓰는 첫 모델을 고른다. 모두 건너뛰어지면 프리셋의 reviewer 대체 후보를 같은 기준으로 이어 훑는다.
// 목록이 비었거나 둘째 이상 검수자 이름이 아니면 이 길을 타지 않는다(호출부가 reviewerLaunch로 간다). usedModels는 activeReviewerModels 결과다.
export function reviewerLaunchExtra({settings, entries, workerRole, workerSession, currentPid, preset: explicitPreset, usedModels = new Map()}) {
  const {identity, family, workerPinned} = workerBasis({settings, entries, workerRole, workerSession, currentPid, explicitPreset});
  const presetName = explicitPreset ?? workerPinned ?? settings?.activePreset;
  const preset = presetName && settings?.presets && Object.hasOwn(settings.presets, presetName) ? settings.presets[presetName] : null;
  // 작업자·지정이 고정한 프리셋이 지금 없으면 거절한다(사라진 이름을 기록에 잇지 않는다). 활성 프리셋이 없으면 대체 후보만 못 읽는다.
  if (!preset && (explicitPreset || workerPinned)) throw new Error(`검수자 시작 거절: 없는 프리셋: ${presetName}`);
  const inheritedFromWorker = !explicitPreset && !identity.launch.compareMode && Boolean(identity.launch.presetSource && workerPinned);
  const origin = inheritedFromWorker ? {presetSource: 'review-for',
    ...(identity.launch.presetWorkKey ? {presetWorkKey: identity.launch.presetWorkKey} : {})} : {};
  // 시작 기록의 settingsPreset 칸: 지정 프리셋이거나 작업자가 고정한 프리셋을 이을 때만 적는다(프리셋 밖 공용 목록이라 그 밖에는 없다).
  const cellPreset = explicitPreset ?? (inheritedFromWorker ? workerPinned : null);
  const skipped = [];
  const done = (candidate, {parsed, other}, reason, cells) => ({
    ...candidate, ...origin, ...cells,
    reviewFor: {role: workerRole, session: workerSession, panePid: String(currentPid),
      model: identity.model, family, reviewerModel: parsed.model, reviewerFamily: other, reason, skipped},
  });
  const sameFamily = other => `작업자 ${identity.model}(${family})와 다른 계열 ${other}`;
  for (const [index, item] of (settings.extraReviewers ?? []).entries()) {
    let candidate;
    try {
      candidate = {cmd: fillLaunchCommand(settings, item), role: 'reviewer', revision: settings.revision, ...item,
        ...(cellPreset ? {preset: cellPreset} : {})};
    } catch (error) { skipped.push(`${item.model}: ${error.message}`); continue; }
    const screened = screenCandidate(settings, candidate, family, usedModels);
    if (screened.why) { skipped.push(`${candidate.model}: ${screened.why}`); continue; }
    return done(candidate, screened, `${sameFamily(screened.other)} 추가 검수자 ${index + 1}번 선택`, {extraReviewerIndex: index + 1});
  }
  for (const [index, value] of (preset?.fallback?.reviewer ?? []).entries()) {
    let candidate;
    try { candidate = launchForFallback(settings, 'reviewer', index + 1, presetName); }
    catch (error) { skipped.push(`${value.model}: ${error.message}`); continue; }
    const screened = screenCandidate(settings, candidate, family, usedModels);
    if (screened.why) { skipped.push(`${candidate.model}: ${screened.why}`); continue; }
    return done(candidate, screened, `${sameFamily(screened.other)} 선택`, {});
  }
  throw new Error(`검수자 시작 거절: 작업자 ${identity.model}(${family})에 맞는 추가 검수자 없음(다른 계열·같은 판 미사용) — ${skipped.join('; ')}`);
}

// `--for <작업자> --as 실행기:모델[:강도]`: 프리셋의 검수자 후보를 훑지 않고 지정한 값 하나만 본다(2026-12-03 [kyle]).
// 프리셋에 검수자 값이 없어도 된다 — 둘째 검수자, 프리셋 검수자를 안 쓰는 업무가 이 길로 붙는다.
// 작업자 쪽 확인(세대·계열)은 reviewerLaunch와 같다. 지정한 값은 등록·차단 검사와 명령 다시 읽기(launchAs)를 지난 뒤,
// 계열을 모르거나 작업자와 같은 계열이면 거절한다(같은 회사 금지는 직접 지정에도 그대로다).
// 프리셋 출처 칸: 작업자가 고정 프리셋으로 떴으면 reviewerLaunch처럼 그 프리셋을 잇고(presetSource 'review-for'),
// 비교 모드 작업자면 settingsPreset에 그 비교 프리셋 이름만 적는다(대체 후보로 뜬 --for 검수자와 같은 꼴). 비교 표시는 남기지 않는다.
export function reviewerLaunchAs({settings, entries, workerRole, workerSession, currentPid, choice}) {
  const identity = inspectCardSendIdentity({entries, session: workerSession, currentPid});
  if (!identity.ok) throw new Error(`검수자 시작 거절: 작업자 실행 모델 확인 실패 — ${identity.message}`);
  const family = modelFamily(identity.model, settings?.families);
  if (!family) throw new Error(`검수자 시작 거절: 작업자 ${identity.model}의 계열을 모른다`);
  // 작업자가 고정한 프리셋(업무·지정·비교)이 지금 설정에 없으면 reviewerLaunch와 같이 거절한다: 사라진 이름을 검수자 기록에 잇지 않는다.
  // 프리셋이 있고 검수자 값만 비어 있는 것은 괜찮다(직접 지정은 프리셋의 검수자 값을 읽지 않는다).
  const workerPinned = identity.launch.compareMode ? identity.launch.settingsPreset
    : identity.launch.presetSource && identity.launch.settingsPreset ? identity.launch.settingsPreset : null;
  if (workerPinned && !Object.hasOwn(settings?.presets ?? {}, workerPinned)) throw new Error(`검수자 시작 거절: 없는 프리셋: ${workerPinned}`);
  const candidate = launchAs(settings, 'reviewer', choice);
  const other = modelFamily(candidate.model, settings.families);
  if (!other) throw new Error(`검수자 시작 거절: 지정한 ${candidate.model}의 계열을 모른다 — 작업자와 다른 계열인지 확인할 수 없다(설정의 families 규칙에 없는 이름)`);
  if (other === family) throw new Error(`검수자 시작 거절: 지정한 ${candidate.model}은(는) 작업자와 같은 계열(${family})이다 — 자기 검수가 된다`);
  const launch = identity.launch;
  const pinned = !launch.compareMode && launch.presetSource && launch.settingsPreset ? launch.settingsPreset : null;
  return {
    ...candidate,
    ...(pinned ? {presetSource: 'review-for', settingsPreset: pinned, ...(launch.presetWorkKey ? {presetWorkKey: launch.presetWorkKey} : {})}
      : launch.compareMode && launch.settingsPreset ? {settingsPreset: launch.settingsPreset} : {}),
    reviewFor: {role: workerRole, session: workerSession, panePid: String(currentPid),
      model: identity.model, family, reviewerModel: candidate.model, reviewerFamily: other,
      reason: `작업자 ${identity.model}(${family})와 다른 계열 ${other} 직접 지정(--as)`, skipped: []},
  };
}
