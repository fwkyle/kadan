// Why: kyle이 비서의 모델·강도를 다른 역할처럼 실행 모델 설정에서 정한다(2026-11-19). 비서는 start --profile로 띄우지 않고
// 체크포인트(secretary-resume.json)에 저장된 명령으로 같은 대화를 다시 열기 때문에, 설정값은 그 명령을 **실행하려고 만드는 순간**에
// 입힌다. 비서를 다시 여는 길(restart 비서·up 복원·codex 비서의 로티 탭 복원)이 이 함수 하나를 지난다.
//
// 규칙
// - 바꾸는 것은 모델과 추론 강도 두 값뿐이다. 실행 파일·대화 ID·다른 옵션·순서는 그대로다.
// - 활성 프리셋의 비서 자리가 비어 있으면 받은 문자열을 그대로 돌려준다(글자 하나 바꾸지 않는다).
// - **자리의 실행기가 명령의 실행기와 같을 때만 입힌다(2026-12-02).** 다르면 모델도 실행기도 바꾸지 않고 받은 명령 그대로 돌려주며,
//   건너뜀(skipped)이 아니라 안내(notice)로 알린다 — 원장 칸을 남기지 않고 복원도 막지 않는다. 실행기가 다르면 같은 대화를
//   이어 열 수 없으므로, 실행기 교체는 끄고 새 명령으로 띄우는 절차(docs/recovery.md)뿐이다.
// - 치환 방식은 명령의 실행기 꼴에 따라 둘이다. 합치지 않고 가른다:
//   · codex(`codex resume <대화> …`, 체크포인트 version 1): codex 옵션 치환(codex-option-merge.mjs replaceModelOptions). 지금까지와 글자까지 같다.
//   · 그 밖의 실행기(체크포인트 version 2, 실행기 표의 resume 꼬리가 붙은 명령): 실행기 표의 모델·강도 자리 치환
//     (runner-table.mjs swapModelSlots — kadan restart <일반 역할> --model-from-settings와 같은 함수). 실행기 이름·옵션 이름을 여기에 두지 않는다.
// - 자리 값은 저장 단계와 같은 판정(runner-settings.mjs checkChoice: 모델이 목록에 있고 그 강도를 지원하는가)을 지나야 쓴다.
//   저장 뒤에 모델 목록이 바뀌었거나 파일을 손으로 고친 값이 실행 명령에 들어가 비서가 뜨지 못하는 일을 막는다.
// - 던지지 않는다. 설정을 못 읽거나 값을 쓸 수 없으면 받은 명령 그대로 돌려주고 이유 낱말을 알린다 — 복원이 설정 때문에 막히면
//   1분마다 도는 up --auto가 되살리기 상한과 사람 호출로 번진다.
import fs from 'node:fs';
import {commandWords, launchIdentityOf} from './ai-identity.mjs';
import {replaceModelOptions, serializeWords} from './codex-option-merge.mjs';
import {conversationOf} from './conversation-ref.mjs';
import {swapModelSlots} from './runner-table.mjs';
import {
  SECRETARY_ROLE, SECRETARY_RUNNER, checkChoice, codexModelsCachePath, findBlocked, isArgvSafeModel, readSettings, runnerChoices,
} from './runner-settings.mjs';
import {activeSlotHome, hasMachine, homeCells, settingsCells} from './runner-slots.mjs';

// 원장 start의 modelFromSettingsSkipped 칸에 남는 이유 낱말과 사람이 읽는 풀이.
export const SECRETARY_SKIP_REASONS = {
  'settings-unreadable': '실행 모델 설정 파일을 읽지 못함',
  'slot-invalid': '비서 자리의 실행기·모델·강도 값이 이름 규칙 밖',
  'model-blocked': '비서 자리의 모델이 정책으로 막혀 있음',
  'catalog-unreadable': '비서 자리 실행기의 모델 목록을 읽지 못해 값을 확인할 수 없음',
  'choice-rejected': '비서 자리의 실행기를 고를 수 없거나, 모델이 목록에 없거나, 그 모델이 지원하지 않는 강도',
  'command-shape': '저장된 명령에서 모델·강도 자리를 하나로 읽지 못함(codex는 resume 꼴, 그 밖은 실행기 표의 틀에 resume 꼬리가 붙은 꼴)',
  'quote-failed': '바꾼 명령을 안전하게 인용하지 못함',
  'verify-failed': '바꾼 명령이 설정값·같은 대화로 다시 읽히지 않음',
  internal: '설정값을 입히다 알 수 없는 오류',
};
export const secretarySkipNote = reason =>
  `비서 실행 모델 설정을 적용하지 못해 저장된 명령 그대로 연다(${SECRETARY_SKIP_REASONS[reason] ?? reason})`;

// 안내(notice): 자리 값을 쓰지 않는 것이 정상인 경우다. 경고가 아니고 원장 칸도 없다.
// - runner-differs: 자리의 실행기와 명령(지금 비서)의 실행기가 다르다.
// - fresh-runner: 새 비서의 첫 시작. 첫 시작 명령에 자리 값을 입히는 것은 codex만 한다(그 밖은 다시 열 때부터 쓴다).
export function secretaryNoticeNote(notice, {fresh = false} = {}) {
  const opens = fresh ? '실행기 명령 그대로 띄운다' : '저장된 명령 그대로 연다';
  if (notice?.kind === 'fresh-runner') {
    return `새 비서의 첫 시작에는 ${SECRETARY_RUNNER} 자리 값만 입힌다 — ${notice.slotRunner} 자리 값은 비서를 같은 대화로 다시 열 때`
      + `(restart·up 복원)부터 쓴다. ${opens}`;
  }
  return `비서 자리의 실행기(${notice?.slotRunner})가 ${fresh ? '띄울' : '지금'} 비서의 실행기(${notice?.commandRunner})와 달라 자리 값을 쓰지 않고 ${opens}`
    + ` — 자리 값은 같은 실행기일 때만 쓴다(맞추기: kadan runners set secretary --runner ${notice?.commandRunner} --model <모델> …,`
    + ' 실행기 바꾸기: 비서를 끄고 새 명령으로 띄운다)';
}
// 결과 하나를 사람이 볼 한 줄로: 적용하지 못했으면 '경고: …', 안내면 '안내: …', 그 밖에는 null.
export function secretarySettingsLine(result, options) {
  if (result?.skipped) return `경고: ${secretarySkipNote(result.skipped)}`;
  if (result?.notice) return `안내: ${secretaryNoticeNote(result.notice, options)}`;
  return null;
}

// 비서 자리를 읽는다(모양만 본다): machine 칸이 있으면 기계 공통에서, 없으면 지금처럼 활성 프리셋에서(runner-slots.mjs).
// 반환: {slot, settings, revision, preset}(자리가 비었으면 slot null) 또는 {skipped: 이유 낱말}. 기계 공통이면 preset은 null이고 scope: 'machine'이 붙는다.
function readSlot(home, read) {
  let settings;
  try { settings = read(home); } catch { return {skipped: 'settings-unreadable'}; }
  const slotSource = activeSlotHome(settings, SECRETARY_ROLE);
  const slot = slotSource?.roles?.[SECRETARY_ROLE] ?? null;
  if (!slot) return {slot: null};
  const {runner, model} = slot;
  // 강도 칸이 없거나 빈 글자면 "강도는 바꾸지 않는다"로 읽는다.
  const effort = slot.effort == null || slot.effort === '' ? null : slot.effort;
  if (typeof slot !== 'object' || !isArgvSafeModel(runner) || !isArgvSafeModel(model)
    || (effort !== null && !isArgvSafeModel(effort))) return {skipped: 'slot-invalid'};
  return {slot: {runner, model, effort}, settings, revision: settings.revision, ...homeCells(slotSource)};
}

// 저장 단계(setRole)와 같은 판정을 쓴다. 통과하면 null, 아니면 이유 낱말. 판정에 쓰는 모델 목록 파일은 한 번만 읽는다.
// 목록을 읽지 못하면(파일 없음·깨짐, 실행기 미등록) 확인하지 못한 값이라 쓰지 않는다 — 저장된 명령은 직전에 실제로 뜬 명령이다.
function rejectSlot(settings, {runner, model, effort}) {
  if (findBlocked(settings, SECRETARY_ROLE, model)) return 'model-blocked';
  let cache;
  const options = {readCodexModels: () => cache ??= JSON.parse(fs.readFileSync(codexModelsCachePath(), 'utf8'))};
  try { runnerChoices(settings, runner, options); } catch { return 'catalog-unreadable'; }
  try { checkChoice(settings, SECRETARY_ROLE, {runner, model, ...(effort === null ? {} : {effort})}, options); }
  catch { return 'choice-rejected'; }
  return null;
}

// 명령이 어느 등록 실행기의 것인가. 읽을 수 없으면 null(그때는 실행기 대조를 하지 않고 아래 꼴 검사가 거른다).
// codex는 모델 옵션이 없는 명령도 다루므로 실행 파일 이름으로, 그 밖은 실행기 신원 판독(kadan-<실행기> 래퍼 포함)으로 읽는다.
function runnerOfCommand(command, words) {
  if (words?.[0]?.split('/').pop() === SECRETARY_RUNNER) return SECRETARY_RUNNER;
  const identity = launchIdentityOf(command);
  return identity.ok || identity.reason === 'no-model' ? identity.harness : null;
}

// codex 꼴: 실행 파일(과 resume <대화>) 뒤의 옵션에서 두 값만 바꾼다. 반환: {command, previous, changed} 또는 {skipped}.
function swapCodex({command, words, slot, fresh}) {
  const keepWords = fresh ? 1 : 3;
  const shape = words && words.length >= keepWords && words[0].split('/').pop() === SECRETARY_RUNNER
    && (fresh || words[1] === 'resume');
  if (!shape) return {skipped: 'command-shape'};
  const head = words.slice(0, keepWords);
  const swapped = replaceModelOptions(words.slice(keepWords), slot);
  if (!swapped) return {skipped: 'command-shape'};
  if (!swapped.changed) return {command, previous: swapped.previous, changed: false};
  const next = serializeWords([...head, ...swapped.args]);
  if (!next) return {skipped: 'quote-failed'};
  // 스스로 확인: 두 값 말고 모든 낱말이 같고, 모델·강도 키가 하나씩 설정값이며, 원장이 읽는 모델도 설정값이다.
  const again = replaceModelOptions(commandWords(next).slice(keepWords), slot);
  const identity = launchIdentityOf(next);
  const sameRest = again && !again.changed && JSON.stringify(again.rest) === JSON.stringify(swapped.rest);
  const sameIdentity = identity.ok && identity.harness === SECRETARY_RUNNER && identity.model === slot.model;
  if (!sameRest || !sameIdentity) return {skipped: 'verify-failed'};
  return {command: next, previous: swapped.previous, changed: true};
}

// 표 길: 실행기 표의 spawn 틀에서 모델·강도 자리를 읽어, resume 꼬리가 붙은 저장 명령의 그 자리 값만 바꾼다.
// swapModelSlots는 끝까지 해석하지 못하면 던진다 — 여기서는 던지지 않고 command-shape로 돌려 저장된 명령 그대로 열게 한다.
// 강도 자리가 없는 틀(강도가 모델 이름에 든 실행기)은 모델만 바꾸고, 강도 자리가 있는데 명령에 없으면 한 번만 넣는다(다음부터는 값만 바꾼다).
function swapTable({command, slot, settings}) {
  const before = launchIdentityOf(command), mode = conversationOf(command);
  if (!before.ok || before.harness !== slot.runner || mode.conversationMode !== 'resume') return {skipped: 'command-shape'};
  let swapped;
  try {
    swapped = swapModelSlots(settings, slot.runner, command, {model: slot.model, effort: slot.effort, expectModel: before.model});
  } catch { return {skipped: 'command-shape'}; }
  const previous = swapped.previous;
  const changed = previous.model !== slot.model || (slot.effort !== null && previous.effort !== slot.effort);
  if (!changed) return {command, previous, changed: false};
  // 스스로 확인: 실행기는 그대로이고 모델이 설정값이며, 같은 대화의 resume으로 읽히고, 한 번 더 입혀도 글자가 달라지지 않는다.
  const after = launchIdentityOf(swapped.command), again = conversationOf(swapped.command);
  let repeat = null;
  try {
    repeat = swapModelSlots(settings, slot.runner, swapped.command, {model: slot.model, effort: slot.effort, expectModel: slot.model}).command;
  } catch { /* 다시 읽히지 않으면 아래에서 거른다 */ }
  if (!after.ok || after.harness !== slot.runner || after.model !== slot.model || again.conversationMode !== 'resume'
    || again.conversationRef !== mode.conversationRef || repeat !== swapped.command) return {skipped: 'verify-failed'};
  return {command: swapped.command, previous, changed: true};
}

// command: 인라인 화면 옵션을 붙이기 전의 저장된 명령(`codex resume <대화> …` 또는 실행기 표의 resume 꼬리가 붙은 명령).
// fresh: true면 새 비서의 첫 시작 명령(`codex` 또는 `codex <옵션…>`)을 받는다. resume 꼴을 요구하지 않고 실행 파일 낱말 하나 뒤에
//   두 값만 바꾼다(quickstart.mjs runUp의 startNew). codex 자리·codex 명령만 입히고, 그 밖의 자리는 안내만 한다. 주지 않으면 다시 여는 길이다.
// pinned: 앞선 호출이 돌려준 pinned(확인을 마친 자리 값·설정 버전·그때의 설정). 주면 설정을 다시 읽지 않고 그 값을 그대로 입힌다.
//   restart 비서 --model-from-settings가 끄기 전에 확인한 값을 끈 뒤에도 그대로 쓰려고 넘긴다.
// 반환: {command, extra, applied, skipped, notice, pinned}
// - command: 실행할 명령. 자리가 비었거나 적용하지 못했거나 실행기가 다르거나 값이 이미 같으면 받은 문자열 그대로다.
// - extra: start 원장에 더할 칸. 적용했으면 restart --model-from-settings(#362)와 같은 칸, 못 했으면 modelFromSettingsSkipped. 안내면 비어 있다.
// - applied: 적용했을 때만 {changed, model, effort, previousModel, previousEffort, revision, preset}.
// - skipped: 적용하지 못한 이유 낱말. 자리가 비어 있는 것과 안내는 이유가 아니다(null).
// - notice: 자리 값을 쓰지 않는 것이 정상인 경우만 {kind: 'runner-differs'|'fresh-runner', slotRunner, commandRunner}.
// - pinned: 적용했을 때만 {slot, revision, preset, settings}. 다음 호출의 pinned로 넘길 수 있다.
export function secretaryCommandFromSettings({home, command, read = readSettings, pinned = null, fresh = false}) {
  const keep = (skipped = null, notice = null) =>
    ({command, extra: skipped ? {modelFromSettingsSkipped: skipped} : {}, applied: null, skipped, notice, pinned: null});
  try {
    const {slot, settings, revision, preset, scope, skipped} = pinned ?? readSlot(home, read);
    const source = scope === 'machine' ? {scope} : {};
    if (skipped) return keep(skipped);
    if (!slot) return keep();
    const words = commandWords(command);
    // 실행기 대조가 먼저다: 다른 실행기의 자리 값은 모델 목록을 읽거나 검사할 이유가 없다(그 목록을 못 읽어 경고가 나는 일도 없다).
    const commandRunner = runnerOfCommand(command, words);
    if (commandRunner && commandRunner !== slot.runner) {
      return keep(null, {kind: 'runner-differs', slotRunner: slot.runner, commandRunner});
    }
    if (fresh && slot.runner !== SECRETARY_RUNNER) return keep(null, {kind: 'fresh-runner', slotRunner: slot.runner, commandRunner});
    const rejected = pinned ? null : rejectSlot(settings, slot);
    if (rejected) return keep(rejected);
    const swapped = slot.runner === SECRETARY_RUNNER ? swapCodex({command, words, slot, fresh}) : swapTable({command, slot, settings});
    if (swapped.skipped) return keep(swapped.skipped);
    const {model, effort} = slot, {previous} = swapped;
    const previousModel = previous.model !== model ? previous.model : null;
    const previousEffort = effort !== null && previous.effort !== effort ? previous.effort : null;
    return {
      command: swapped.command, skipped: null, notice: null,
      extra: {
        modelFromSettings: true, settingsRevision: revision, ...settingsCells({preset, scope}),
        runnerChoice: {runner: slot.runner, model, ...(effort ? {effort} : {})},
        ...(previousModel ? {previousModel} : {}), ...(previousEffort ? {previousEffort} : {}),
      },
      applied: {changed: swapped.changed, model, effort, previousModel: previous.model, previousEffort: previous.effort,
        revision, preset, ...source},
      pinned: {slot, revision, preset, settings, ...source},
    };
  } catch { return keep('internal'); }
}

// 새 비서의 첫 시작(quickstart.mjs runUp의 secretarySettings 자리)에 넣는 함수. 결과에 사람이 읽을 한 줄(note)을 더한다.
// 새 비서의 첫 시작 경고에 쓰는 풀이. 복원 전용 설명(저장된 명령·resume 꼴)이 든 낱말만 첫 시작에 맞게 바꾼다.
export const SECRETARY_FRESH_SKIP_REASONS = {
  ...SECRETARY_SKIP_REASONS,
  'command-shape': `실행기 명령이 ${SECRETARY_RUNNER}가 아니거나 모델·강도 옵션 자리를 하나로 읽지 못함`,
};
export const freshSecretarySettings = home => ({command}) => {
  const result = secretaryCommandFromSettings({home, command, fresh: true});
  return {...result, note: result.skipped
    ? `비서 실행 모델 설정을 적용하지 못해 실행기 명령 그대로 띄운다(${SECRETARY_FRESH_SKIP_REASONS[result.skipped] ?? result.skipped})`
    : result.notice ? secretaryNoticeNote(result.notice, {fresh: true}) : null};
};

// 비서 자리 값이 사는 곳의 이름(안내 글용). 설정을 못 읽으면 지금까지의 말(활성 프리셋)이다.
export function secretarySlotWhere(home, read = readSettings) {
  try { return hasMachine(read(home)) ? '기계 공통' : '활성 프리셋'; } catch { return '활성 프리셋'; }
}

// 설정 화면·runners show의 '무엇이 일어나는가' 한 줄. 자리가 비어 있으면 null이다.
// codex 자리는 지금까지와 같은 글이다. 그 밖의 실행기는 옵션 이름을 코드에 두지 않으려고 모델·강도 값만 적는다
// (실제 자리는 그 실행기의 실행기 표 spawn 틀에서 읽는다).
export function secretaryCommandLabel(value) {
  if (!value) return null;
  if (value.runner === SECRETARY_RUNNER) {
    const effort = value.effort ? ` -c model_reasoning_effort="${value.effort}"` : '';
    return `비서를 다시 열 때(restart·up 복원·로티 탭 복원) 저장된 명령의 모델·강도만 바꾼다: --model ${value.model}${effort}`;
  }
  return `비서가 ${value.runner}일 때 다시 열면(restart·up 복원) 저장된 명령의 모델·강도 자리 값만 바꾼다: 모델 ${value.model}`
    + `${value.effort ? ` · 강도 ${value.effort}` : ''} — 비서의 실행기가 ${value.runner}가 아니면 쓰지 않는다`;
}

// 적용하지 못했거나 안내할 것이 있을 때 사람이 볼 한 줄을 표준 오류에 낸다(호출자가 다른 출력 길을 주지 않았을 때의 기본).
export const warnSecretarySkip = result => { const line = secretarySettingsLine(result); if (line) console.error(line); };
