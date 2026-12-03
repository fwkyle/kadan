// 실제 작업자 세대를 기준으로 검수자 후보를 고른다. 발령 입구의 검사는 바꾸지 않는다.
import {inspectCardSendIdentity, launchIdentityOf} from './ai-identity.mjs';
import {checkChoice, launchFor, launchForFallback, modelFamily} from './runner-settings.mjs';
import {launchAs} from './start-as.mjs';

export function reviewerLaunch({settings, entries, workerRole, workerSession, currentPid, preset: explicitPreset}) {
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
  for (const [index, value] of candidates.entries()) {
    let candidate;
    try {
      candidate = index === 0 ? launchFor(settings, 'reviewer', presetName)
        : launchForFallback(settings, 'reviewer', index, presetName);
    } catch (error) { skipped.push(`${value.model}: ${error.message}`); continue; }
    // 설정의 model뿐 아니라 실제 명령에서도 같은 모델이 읽혀야 한다.
    const parsed = launchIdentityOf(candidate.cmd);
    const other = parsed.ok && modelFamily(parsed.model, settings.families);
    if (!other || other === family || parsed.model !== candidate.model) {
      // 명령에 박힌 모델이 설정과 다르면 계열 비교보다 먼저 그 원인을 적는다.
      const why = parsed.ok && parsed.model !== candidate.model ? '명령·설정 모델 다름'
        : other === family ? '작업자와 같은 계열' : '명령·계열 확인 불가';
      skipped.push(`${candidate.model}: ${why}`);
      continue;
    }
    try { checkChoice(settings, 'reviewer', candidate); }
    catch (error) { skipped.push(`${candidate.model}: ${error.message}`); continue; }
    return {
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
  }
  throw new Error(`검수자 시작 거절: 작업자 ${identity.model}(${family})에 맞는 다른 계열 검수자 없음 — ${skipped.join('; ')}`);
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
