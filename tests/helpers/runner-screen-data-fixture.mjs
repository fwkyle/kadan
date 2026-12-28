// 실행 모델 화면의 "데이터 층" 시험 자료(프리셋 분리 PR 3a, 기대값 표 H1~H8).
// collectScreen()은 machine 칸이 없는 설정에 화면의 순수 함수(변경안 조작·저장 요청 본문·지문·바뀐 줄·되돌리기 판단·사건 요약·
// 세션 출처)를 걸어 결과 한 벌을 모은다. H1의 "origin/main과 같다" 대조에 쓴다: 이미 있던 화면 모듈(gui/src의 .ts)과 그 공개
// 함수만 써서, machine을 모르는 화면 코드에서도 돌아 기준값(tests/fixtures/runner-screen-data-baseline.json)을 만들 수 있어야 한다.
import {createHash} from 'node:crypto';
import {c, opsShaped} from './runner-slots-fixture.mjs';

const gui = name => new URL(`../../gui/src/${name}`, import.meta.url).href;
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value ?? null));
const attempt = fn => { try { return fn(); } catch (error) { return {error: error.message}; } };

export const ROLE_LABELS = {conductor: '감독', worker: '작업자', 'worker-hard': '어려운 일 작업자', reviewer: '검수자', super: '슈퍼감독',
  watch: '감시 AI', senior: '시니어', explain: '설명 AI', secretary: '비서'};
export const ROLES = Object.keys(ROLE_LABELS);
// 화면이 받는 실행기 목록 꼴(서버 runnersData의 catalog와 같은 칸).
export const catalogOf = settings => Object.fromEntries(Object.entries(settings.runners).map(([name, spec]) =>
  [name, {spawn: spec.spawn, needsEffort: spec.spawn.includes('{effort}'), table: {...(spec.exec ? {exec: spec.exec} : {})}, models: spec.models}]));

// 변경안 조작: [이름, 역할, 대체 후보 칸인가, 값, 조작]
export const STAGES = [
  ['worker 값', 'worker', false, c('claude', 'claude-t-opus', 'medium'), 'add'],
  ['reviewer 값', 'reviewer', false, c('codex', 'gpt-t-astra', 'high'), 'add'],
  ['worker-hard 값', 'worker-hard', false, c('claude', 'claude-t-opus', 'high'), 'add'],
  ['watch 값', 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add'],
  ['super 값', 'super', false, c('codex', 'gpt-t-sol', 'high'), 'add'],
  ['explain 값', 'explain', false, c('agy', 'gem-t-high'), 'add'],
  ['secretary 값', 'secretary', false, c('codex', 'gpt-t-astra', 'high'), 'add'],
  ['watch 값(모델 안 고름)', 'watch', false, c('codex', ''), 'add'],
  ['senior 추가', 'senior', true, c('codex', 'gpt-t-sol', 'high'), 'add'],
  ['senior 1번 삭제', 'senior', true, c('codex', 'gpt-t-sol', 'high'), 'remove:1'],
  ['senior 2번 위로', 'senior', true, c('codex', 'gpt-t-sol', 'high'), 'up:2'],
  ['watch 후보 추가', 'watch', true, c('codex', 'gpt-t-sol', 'low'), 'add'],
  ['watch 후보 1번 삭제', 'watch', true, c('codex', 'gpt-t-sol', 'low'), 'remove:1'],
  ['watch 후보 2번 고치기', 'watch', true, c('codex', 'gpt-t-luna', 'high'), 'replace:2'],
  ['watch 후보 2번 위로', 'watch', true, c('codex', 'gpt-t-luna', 'high'), 'up:2'],
  ['super 후보 추가', 'super', true, c('codex', 'gpt-t-astra', 'low'), 'add'],
  ['explain 후보 추가', 'explain', true, c('agy', 'gem-t-xhigh'), 'add'],
  ['reviewer 후보 1번 아래로', 'reviewer', true, c('codex', 'gpt-t-sol', 'high'), 'down:1'],
  ['worker-hard 후보 추가', 'worker-hard', true, c('codex', 'gpt-t-sol', 'high'), 'add'],
  ['secretary 후보 추가(거절)', 'secretary', true, c('codex', 'gpt-t-sol', 'high'), 'add'],
  ['watch 후보 9번 삭제(거절)', 'watch', true, c('codex', 'gpt-t-sol', 'low'), 'remove:9'],
];

// 세션 출처 한 줄: [줄 이름, 살아 있는 세션들]
const session = (profile, launch, pidState = 'match') => ({role: `r-${profile}`, profile, launch, pidState});
export const ORIGINS = [
  ['worker', [session('worker', {source: 'settings'}), session('worker', {source: 'fallback', fallbackIndex: 2}), session('worker', {source: 'override'})]],
  ['worker-hard', [session('worker', {source: 'settings', hard: true}), session('worker', {source: 'settings'})]],
  ['reviewer', [session('reviewer', {source: 'review-for'}), session('reviewer', {source: 'resume'}), session('reviewer', {source: 'settings'}, 'changed')]],
  ['super', [session('super', {source: 'override'})]],
  ['watch', [session('worker', {source: 'settings'})]],
  ['conductor', null],
];

export async function collectScreen(make = () => opsShaped()) {
  const draft = await import(gui('preset-draft.ts'));
  const runner = await import(gui('runner-draft.ts'));
  const revert = await import(gui('revert.ts'));
  const origin = await import(gui('launch-origin.ts'));
  const settings = make(), data = {catalog: catalogOf(settings), roles: ROLE_LABELS};
  const out = {};
  out.stamp = draft.presetStamp(settings);
  // 저장 요청 본문은 글자 그대로 싣는다(바이트 대조).
  out.save = draft.presetSaveFields(settings, '이유');
  out.read = Object.fromEntries(ROLES.map(role => [role, {list: runner.listOf(settings, role), value: runner.ownPart(settings, role, false),
    listPart: runner.ownPart(settings, role, true), labels: runner.fallbackLabels(settings, role)}]));
  out.stage = {};
  const staged = {};
  for (const [name, role, fallback, value, op] of STAGES) {
    const next = attempt(() => draft.stagePreset(settings, role, fallback, value, op));
    if (next.error) { out.stage[name] = next; continue; }
    staged[name] = next;
    out.stage[name] = {settings: sha(next), save: draft.presetSaveFields(next, '이유').value,
      stamp: sha(draft.presetStamp(next)), changed: runner.changedRoles(settings, next, ROLES),
      emptyModel: runner.emptyModelRoles(next, ROLES), effort: runner.effortProblems(next, ROLES, data.catalog)};
  }
  out.clear = Object.fromEntries(['worker-hard', 'secretary', 'super', 'watch'].map(role => {
    const next = attempt(() => draft.clearPreset(settings, role));
    return [role, next.error ? next : {settings: sha(next), save: sha(draft.presetSaveFields(next, '이유').value), changed: runner.changedRoles(settings, next, ROLES)}];
  }));
  out.registered = {value: sha(draft.withRegistered(settings, 'watch', false, c('codex', 'gpt-t-luna', 'low'), 130)),
    list: sha(draft.withRegistered(settings, 'watch', true, c('codex', 'gpt-t-luna', 'low'), 130))};
  out.follow = [draft.followSettings({...settings, revision: 125}, settings).revision, draft.adoptSettings({...settings, revision: 125}, settings).revision,
    draft.adoptSettings({...settings, revision: 100}, settings).revision];
  out.reason = [draft.reasonFor('', ['감시 AI', '작업자']), draft.reasonFor(' 직접 적음 ', ['감시 AI'])];

  // 되돌리기: "그 변경 직후"의 저장된 설정(saved)에서 사건을 되돌린다. 사건은 변경안 조작의 앞뒤 값으로 만든다.
  const active = settings.activePreset, was = settings.presets[active];
  const setEvent = (name, role, extra = {}) => ({saved: staged[name], event: {kind: 'runner-settings', action: 'set', preset: active, role, revision: 122,
    before: was.roles[role] ?? null, after: staged[name].presets[active].roles[role] ?? null, ...extra}});
  const listEvent = (name, role) => ({saved: staged[name], event: {kind: 'runner-settings', action: 'fallback', preset: active, role, revision: 122,
    before: was.fallback?.[role] ?? [], after: staged[name].presets[active].fallback?.[role] ?? []}});
  const cleared = draft.clearPreset(settings, 'worker-hard');
  const cases = {
    'set worker': setEvent('worker 값', 'worker'),
    'set watch': setEvent('watch 값', 'watch'),
    'set super': setEvent('super 값', 'super'),
    'set secretary': setEvent('secretary 값', 'secretary'),
    'set senior(목록)': setEvent('senior 1번 삭제', 'senior'),
    'fallback watch': listEvent('watch 후보 1번 삭제', 'watch'),
    'fallback reviewer': listEvent('reviewer 후보 1번 아래로', 'reviewer'),
    'fallback super': listEvent('super 후보 추가', 'super'),
    'set worker-hard --clear(대체 후보 함께)': {saved: cleared, event: {kind: 'runner-settings', action: 'set', preset: active, role: 'worker-hard', revision: 122,
      before: was.roles['worker-hard'], after: null, fallbackBefore: was.fallback['worker-hard']}},
    '프리셋 저장(통째)': {saved: staged['watch 값'], event: {kind: 'runner-settings', action: 'preset-import', preset: active, revision: 122,
      before: was, after: staged['watch 값'].presets[active]}},
    '프리셋 새로 만듦': {saved: settings, event: {kind: 'runner-settings', action: 'preset-import', preset: '새것', revision: 122, before: null, after: was}},
    '다른 프리셋의 변경': {saved: staged['watch 값'], event: {...setEvent('watch 값', 'watch').event, preset: 'B-x'}},
    '즐겨찾기': {saved: settings, event: {kind: 'runner-settings', action: 'favorite', revision: 122, before: [], after: [c('codex', 'gpt-t-sol', 'high')]}},
    '모르는 동작': {saved: settings, event: {kind: 'runner-settings', action: 'machine-like-unknown', revision: 122}},
    '그 뒤에 또 바뀜': {saved: settings, event: setEvent('watch 값', 'watch').event},
    '비울 수 없는 자리의 이전 값 없음': {saved: staged['watch 값'], event: {...setEvent('watch 값', 'watch').event, before: null}},
  };
  out.revert = {};
  for (const [name, {saved, event}] of Object.entries(cases)) {
    const plan = revert.planRevert(event, saved, saved, data);
    const applied = plan.state === 'ready' ? plan.apply(saved) : null;
    out.revert[name] = plain({slots: revert.eventSlots(event), describe: revert.describeEvent(event, ROLE_LABELS),
      plan: {state: plan.state, reason: plan.reason, roles: plan.roles},
      ...(applied ? {applied: sha(applied), appliedSave: sha(draft.presetSaveFields(applied, '이유').value),
        again: revert.planRevert(event, saved, applied, data).state,
        blockCompareOn: revert.revertSaveBlock([event], saved, applied, true), blockCompareOff: revert.revertSaveBlock([event], saved, applied, false)} : {})});
  }
  out.revertReason = revert.revertReason([{revision: 5}, {revision: 9}, {}]);
  out.origin = Object.fromEntries(ORIGINS.map(([row, live]) => [row, origin.originLine(live, row)]));
  return plain(out);
}
