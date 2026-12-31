// 프리셋 밖 공용 추가 검수자 목록(extraReviewers, 2026-12-10 [kyle]): 저장·show·삭제 보호, `start <판>-검수자-N --for` 선택,
// 발령 검사, 미리 보기, 재시작 이어쓰기, 한도 교대의 같은 판 건너뛰기. 모델 이름은 모두 가짜이고 운영 홈·tmux에 닿지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cmdStart} from '../src/commands/start.mjs';
import {floor} from '../src/floor.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createReadAhead} from '../src/read-ahead.mjs';
import {inspectCardSendIdentity} from '../src/ai-identity.mjs';
import {boardFromRole} from '../src/board.mjs';
import {guardedReason} from '../src/autopilot-guard.mjs';
import {inspectDispatchRunnerGuard} from '../src/dispatch-runner-guard.mjs';
import {previewAfterSettingsChange} from '../src/relaunch-preview.mjs';
import {reopenRole} from '../src/reopen.mjs';
import {restartRole} from '../src/restart.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {generationLog} from './helpers/generation-log.mjs';
import {
  activeReviewerModels, extraReviewerCarryCells, isExtraReviewerRole, ledgerIdentityOf, reviewerBoard, reviewerLaunch, reviewerLaunchExtra,
} from '../src/reviewer-launch.mjs';
import {PICK_TTL_MS, STALE_LOCK_MS, pickReviewerLaunch, releaseExtraReviewerPicks, reserveExtraReviewerPick} from '../src/extra-reviewer-picks.mjs';
import {DEFAULT_FAMILIES, fillLaunchCommand, readSettings, removeRunnerModel, setExtraReviewers} from '../src/runner-settings.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {limitFallbackLine} from '../src/watch-limit-fallback.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

const item = (runner, model) => ({runner, model});
const GPT_A = item('codex', 'gpt-t-a'), GPT_B = item('codex', 'gpt-t-b');
const GLM = item('codex', 'zai/glm-t-a'), GEMINI = item('agy', 'google/gemini-t-a');
const SONNET = item('claude', 'claude-t-sonnet'), OPUS = item('claude', 'claude-t-opus');
const EXTRA = [GEMINI, GLM, OPUS];
const models = list => list.map(model => ({model, efforts: []}));
// 작업자 claude(프리셋 A), 프리셋 검수자 gpt-t-a, 대체 후보 [gpt-t-a, gpt-t-b]. 강도 칸이 없는 틀이라 항목에 강도를 쓰지 않는다.
const baseSettings = (patch = {}) => ({
  version: 1, revision: 5, activePreset: 'A', families: DEFAULT_FAMILIES, blocked: [],
  runners: {
    codex: {spawn: 'codex --model {model}', models: models(['gpt-t-a', 'gpt-t-b', 'zai/glm-t-a', 'mystery-t'])},
    claude: {spawn: 'claude --model {model}', models: models(['claude-t-sonnet', 'claude-t-opus'])},
    agy: {spawn: 'agy --model {model}', models: models(['google/gemini-t-a'])},
  },
  presets: {A: {roles: {worker: SONNET, reviewer: GPT_A}, fallback: {reviewer: [GPT_A, GPT_B]}}},
  ...patch,
});
const withExtra = (patch = {}) => baseSettings({extraReviewers: EXTRA, ...patch});
function homeWith(settings) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-reviewers-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings, null, 2));
  return home;
}
const WORKER = 't-작업자';
const workerStart = (extra = {}) => ({kind: 'start', session: `kadan-${WORKER}`, role: WORKER, panePid: '41',
  cmd: fillLaunchCommand(baseSettings(), SONNET), roleProfile: 'worker', ...extra});
const reviewerStart = (role, value, extra = {}) => ({kind: 'start', session: `kadan-${role}`, role, panePid: '7',
  cmd: fillLaunchCommand(baseSettings(), value), roleProfile: 'reviewer', reviewFor: {role: WORKER}, ...extra});
const used = (entries, role) => activeReviewerModels({entries, selfRole: role, board: boardFromRole(role), workerRole: WORKER,
  identityOf: ledgerIdentityOf});
const pick = (settings, entries, role, more = {}) => reviewerLaunchExtra({settings, entries, workerRole: WORKER,
  workerSession: `kadan-${WORKER}`, currentPid: '41', usedModels: used(entries, role), ...more});

test('1. 설정 저장·show·거절 문구·비우기·손상 파일·모델 삭제 보호', () => {
  const home = homeWith(baseSettings()), records = [];
  const meta = revision => ({revision, by: 'kyle', reason: '시험', record: entry => records.push(entry)});
  assert.equal(readSettings(home).extraReviewers, undefined);
  assert.deepEqual(runnersCommand(['show'], {}, {home}).extraReviewers, []);
  assert.equal(setExtraReviewers(home, {items: EXTRA, ...meta(5)}).revision, 6);
  assert.deepEqual(readSettings(home).extraReviewers, EXTRA);
  assert.deepEqual(records.at(-1), {kind: 'runner-settings', action: 'extra-reviewers', by: 'kyle', reason: '시험', revision: 6, before: [], after: EXTRA});
  const shown = runnersCommand(['show'], {}, {home}).extraReviewers;
  assert.deepEqual(shown.map(({cmd, ...rest}) => rest), EXTRA);
  assert.match(shown[0].cmd, /--model google\/gemini-t-a/);
  assert.throws(() => setExtraReviewers(home, {items: [GLM], ...meta(5)}), /설정이 바뀌었다/);
  assert.throws(() => setExtraReviewers(home, {items: EXTRA, ...meta(6)}), /바뀐 것이 없다/);
  assert.throws(() => setExtraReviewers(home, {items: [GLM, GLM], ...meta(6)}), /같은 실행기·모델 추가 검수자가 두 번/);
  assert.throws(() => setExtraReviewers(home, {items: [item('codex', 'nope')], ...meta(6)}), /추가 검수자 1번: codex에서 고를 수 없는 모델/);
  assert.throws(() => setExtraReviewers(home, {items: [item('codex', 'mystery-t')], ...meta(6)}), /추가 검수자 1번: mystery-t의 계열을 모른다/);
  assert.throws(() => setExtraReviewers(home, {items: [{...GLM, effort: 'high'}], ...meta(6)}), /강도를 받지 않는다/);
  assert.throws(() => setExtraReviewers(home, {items: 'x', ...meta(6)}), /추가 검수자 목록 필요/);
  // 모델 삭제 보호: 목록에 든 모델은 지울 수 없다.
  assert.throws(() => removeRunnerModel(home, {runner: 'agy', model: 'google/gemini-t-a', ...meta(6)}), /쓰는 곳이 있어 지울 수 없다 — 추가 검수자 1번/);
  // CLI 하위 명령: --set 필수, 빈 글이면 비움(칸 자체가 사라진다).
  const context = {home, by: 'kyle', record: entry => records.push(entry)};
  assert.throws(() => runnersCommand(['extra-reviewers'], {revision: 6, reason: '시험'}, context), /추가 검수자 목록 필요/);
  runnersCommand(['extra-reviewers'], {set: 'codex:zai/glm-t-a,agy:google/gemini-t-a', revision: 6, reason: '시험'}, context);
  assert.deepEqual(readSettings(home).extraReviewers, [GLM, GEMINI]);
  runnersCommand(['extra-reviewers'], {set: '', revision: 7, reason: '비움'}, context);
  assert.equal(Object.hasOwn(readSettings(home), 'extraReviewers'), false);
  assert.throws(() => runnersCommand(['extra-reviewers'], {set: '', revision: 8, reason: '또 비움'}, context), /바뀐 것이 없다/);
  assert.match(runnersCommand([], {help: true}, context), /extra-reviewers --set/);
  // 차단된 모델은 저장 때 거절한다.
  const blocked = homeWith(baseSettings({blocked: [{model: 'gpt-t-b', roles: ['reviewer'], reason: '시험 차단'}]}));
  assert.throws(() => setExtraReviewers(blocked, {items: [GPT_B], ...meta(5)}), /추가 검수자 1번: 정책으로 막은 모델: gpt-t-b/);
  // 손상된 칸은 말없이 비우지 않고 읽기를 거절한다.
  for (const bad of ['x', {a: 1}, [null], [{runner: 'codex'}], [{runner: 'codex', model: 'a b'}], [{runner: 'codex', model: 'a', effort: 3}]]) {
    const broken = homeWith({...baseSettings(), extraReviewers: bad});
    assert.throws(() => readSettings(broken), /실행 모델 설정 손상\(extraReviewers 칸 모양\)/, JSON.stringify(bad));
  }
  assert.deepEqual(readSettings(homeWith({...baseSettings(), extraReviewers: []})).extraReviewers, []);
});

test('2. Autopilot 중 역할 세션은 extra-reviewers 쓰기에 --quote가 필요하다', () => {
  assert.match(guardedReason('runners', ['extra-reviewers'], {set: 'agy:google/gemini-t-a'}), /^runners extra-reviewers/);
  assert.equal(guardedReason('runners', ['extra-reviewers'], {quote: '추가 검수자 목록을 바꿔 줘'}), null);
});

test('3. 이름 판별: 둘째 이상 검수자만 추가 검수자 길을 탄다', () => {
  for (const role of ['t-검수자-2', 't-검수자-9', 't-검수자-10', 't-reviewer-3', '검수자-2']) assert.equal(isExtraReviewerRole(role), true, role);
  for (const role of ['t-검수자', 't-검수자-1', 't-검수자-0', 't-검수자-02', 't-검수자-2-x', 't-작업자', '', undefined]) assert.equal(isExtraReviewerRole(role), false, String(role));
});

test('4. 작업자 claude: 검수자-2=gemini, -3=glm, -4=claude 건너뛰고 대체 후보에서 다음 미사용', () => {
  const settings = withExtra();
  const entries = [workerStart(), reviewerStart('t-검수자', GPT_A)];
  const second = pick(settings, entries, 't-검수자-2');
  assert.equal(second.model, 'google/gemini-t-a');
  assert.equal(second.extraReviewerIndex, 1);
  assert.equal(second.fallbackIndex, undefined);
  assert.equal(second.reviewFor.reviewerFamily, 'gemini');
  assert.equal(second.reviewFor.family, 'claude');
  assert.deepEqual(second.reviewFor.skipped, []);
  assert.match(second.cmd, /^agy --model google\/gemini-t-a/);
  entries.push(reviewerStart('t-검수자-2', GEMINI));
  const third = pick(settings, entries, 't-검수자-3');
  assert.equal(third.model, 'zai/glm-t-a');
  assert.equal(third.extraReviewerIndex, 2);
  assert.match(third.reviewFor.skipped[0], /google\/gemini-t-a: 같은 판 검수자\(t-검수자-2\)가 이미 사용 중/);
  entries.push(reviewerStart('t-검수자-3', GLM));
  const fourth = pick(settings, entries, 't-검수자-4');
  assert.equal(fourth.model, 'gpt-t-b');
  assert.equal(fourth.extraReviewerIndex, undefined);
  assert.equal(fourth.fallbackIndex, 2);
  assert.match(fourth.reviewFor.skipped.join('; '), /claude-t-opus: 작업자와 같은 계열/);
  assert.match(fourth.reviewFor.skipped.join('; '), /gpt-t-a: 같은 판 검수자\(t-검수자\)가 이미 사용 중/);
});

test('5. 종료한 검수자·다른 판 검수자는 사용 중으로 세지 않고, 같은 작업자를 검수하는 다른 판 이름은 센다', () => {
  const settings = withExtra();
  const entries = [workerStart(), reviewerStart('t-검수자', GPT_A), reviewerStart('t-검수자-2', GEMINI)];
  assert.equal(pick(settings, entries, 't-검수자-3').model, 'zai/glm-t-a');
  entries.push({kind: 'stop', session: 'kadan-t-검수자-2'});
  assert.equal(pick(settings, entries, 't-검수자-3').model, 'google/gemini-t-a', '종료한 검수자는 제외');
  // 다른 판(x)의 검수자가 다른 작업자(x-작업자)를 검수하며 gemini를 쓰고 있어도 이 판 선택에는 영향이 없다.
  entries.push(reviewerStart('x-검수자-2', GEMINI, {reviewFor: {role: 'x-작업자'}}));
  assert.equal(pick(settings, entries, 't-검수자-3').model, 'google/gemini-t-a', '다른 판 제외');
  // 판 이름이 달라도 같은 작업자(reviewFor.role)를 검수 중이면 센다.
  entries.push(reviewerStart('z-검수자', GEMINI));
  assert.equal(pick(settings, entries, 't-검수자-3').model, 'zai/glm-t-a', '같은 작업자를 검수하는 다른 이름');
  // 자기 자신(이름이 같은 옛 세대 start)은 제외한다.
  assert.equal(used([...entries, reviewerStart('t-검수자-3', GLM)], 't-검수자-3').has('zai/glm-t-a'), false);
  // 검수자가 아닌 세션(작업자)·마지막 수명 사건이 stop인 세션은 모델을 내지 않는다.
  assert.equal(used([workerStart()], 't-검수자-2').size, 0);
});

test('6. 차단·미등록·명령 불일치 항목은 건너뛰고 대체 후보로 이어 가며, 모두 탈락하면 거절한다', () => {
  const entries = [workerStart()];
  const settings = withExtra({extraReviewers: [item('missing', 'x'), item('codex', 'zai/glm-t-a'), GEMINI],
    blocked: [{model: 'zai/glm-t-a', roles: ['reviewer'], reason: '시험 차단'}]});
  const got = pick(settings, entries, 't-검수자-2');
  assert.equal(got.model, 'google/gemini-t-a');
  assert.equal(got.extraReviewerIndex, 3);
  assert.match(got.reviewFor.skipped[0], /^x: 실행 모델 설정의 실행기 틀 없음/);
  assert.match(got.reviewFor.skipped[1], /^zai\/glm-t-a: 정책으로 막은 모델/);
  // 틀에 박힌 모델이 설정 모델과 다르면 그 원인을 먼저 적고, 목록이 모두 탈락하면 대체 후보를 같은 기준으로 훑는다.
  const hardcoded = withExtra({extraReviewers: [GLM]});
  hardcoded.runners.codex.spawn = 'codex --model gpt-t-a';
  const viaFallback = pick(hardcoded, entries, 't-검수자-2');
  assert.match(viaFallback.reviewFor.skipped[0], /^zai\/glm-t-a: 명령·설정 모델 다름/);
  assert.equal(viaFallback.fallbackIndex, 1);
  assert.equal(viaFallback.extraReviewerIndex, undefined);
  // 목록은 작업자와 같은 계열뿐이고 대체 후보도 없으면 거절한다(세션을 만들기 전 단계).
  const none = withExtra({extraReviewers: [OPUS]});
  none.presets.A.fallback.reviewer = [];
  assert.throws(() => pick(none, entries, 't-검수자-2'), /추가 검수자 없음\(다른 계열·같은 판 미사용\).*claude-t-opus: 작업자와 같은 계열/);
});

test('7. 작업자가 고정한 프리셋은 기록에 잇고, 없어졌거나 다른 지정 프리셋은 거절한다', () => {
  const settings = withExtra();
  const pinned = [workerStart({presetSource: 'work', settingsPreset: 'A', presetWorkKey: 'r/work-1'})];
  const got = pick(settings, pinned, 't-검수자-2');
  assert.equal(got.presetSource, 'review-for');
  assert.equal(got.presetWorkKey, 'r/work-1');
  assert.equal(got.preset, 'A');
  assert.equal(pick(settings, [workerStart()], 't-검수자-2').presetSource, undefined);
  assert.throws(() => pick(settings, [workerStart({presetSource: 'work', settingsPreset: 'gone'})], 't-검수자-2'), /없는 프리셋: gone/);
  assert.throws(() => pick(settings, pinned, 't-검수자-2', {preset: 'B'}), /지정 프리셋\(B\)이 작업자 t-작업자의 프리셋\(A\)과 다르다/);
});

test('8. 프리셋 검수자 값이 비어도 추가 검수자 길은 거절하지 않고, 첫 검수자 길(reviewerLaunch)은 그대로다', () => {
  const settings = withExtra();
  delete settings.presets.A.roles.reviewer;
  assert.equal(pick(settings, [workerStart()], 't-검수자-2').model, 'google/gemini-t-a');
  assert.throws(() => reviewerLaunch({settings, entries: [workerStart()], workerRole: WORKER, workerSession: `kadan-${WORKER}`, currentPid: '41'}),
    /검수자 1순위 설정이 없다/);
  const normal = withExtra();
  assert.equal(reviewerLaunch({settings: normal, entries: [workerStart()], workerRole: WORKER, workerSession: `kadan-${WORKER}`,
    currentPid: '41'}).model, 'gpt-t-a');
});

// 발령 검사: 세션의 실제 시작 명령(fillLaunchCommand)에서 읽은 값을 지금 설정과 대조한다.
// index: 시작 기록의 목록 번호(extraReviewerIndex). 기본 1 = 추가 검수자 목록에서 뜬 세션, null = 번호 없는 일반 검수자.
function guard(settings, value, {extra = {}, cmd = null, cmdSuffix = '', index = 1, reviewWorker = () => ({alive: true, model: 'claude-t-sonnet'}), preset = null} = {}) {
  const start = reviewerStart('t-검수자-2', value, {cmd: `${cmd ?? fillLaunchCommand(baseSettings(), value)}${cmdSuffix}`, launchSource: 'review-for',
    ...(index === null ? {} : {extraReviewerIndex: index}), ...extra});
  const identity = inspectCardSendIdentity({entries: [start], session: start.session, currentPid: '7'});
  return inspectDispatchRunnerGuard({home: 'unused', role: 't-검수자-2', session: start.session, profile: 'reviewer', phaseProfile: 'reviewer',
    identity, readSettingsFn: () => settings, reviewWorker, ...(preset ? {workPreset: preset, hasWork: true} : {})});
}

test('9. 발령 검사: 목록 항목은 통과(기록 남김), 빠지면 거절, 차단·계열 충돌 거절, 강도·인자만 다르면 경고', () => {
  const settings = withExtra();
  const pass = guard(settings, GEMINI);
  assert.deepEqual(pass, {result: 'pass', ledger: {result: 'pass', code: 'extra-reviewer', extraReviewerIndex: 1, settingsRevision: 5}});
  assert.equal(guard(settings, GLM).ledger.extraReviewerIndex, 2);
  // 번호 없는 일반 검수자(프리셋 1순위)는 지금처럼 기록 없이 통과한다.
  assert.deepEqual(guard(settings, GPT_A, {index: null}), {result: 'pass'});
  // 목록에서 빠지면 거절한다(폴백으로 넘기지 않는다).
  const removed = withExtra({extraReviewers: [GLM]});
  assert.equal(guard(removed, GEMINI).result, 'reject');
  assert.equal(guard(removed, GEMINI).code, 'extra-reviewer-invalid');
  assert.match(guard(removed, GEMINI).message, /kadan start t-검수자-2 --profile reviewer --for t-작업자/);
  assert.equal(guard(baseSettings(), GEMINI).code, 'extra-reviewer-invalid');
  // 설정 파일이 없으면 다시 검사할 수 없어 거절한다(프리셋 값이 비어 있어도 같다).
  const noFile = inspectDispatchRunnerGuard({home: 'unused', role: 't-검수자-2', session: 'kadan-t-검수자-2', profile: 'reviewer', phaseProfile: 'reviewer',
    identity: inspectCardSendIdentity({entries: [reviewerStart('t-검수자-2', GEMINI, {extraReviewerIndex: 1})], session: 'kadan-t-검수자-2', currentPid: '7'}),
    readSettingsFn: () => null});
  assert.equal(noFile.code, 'settings-unreadable');
  assert.match(noFile.message, /추가 검수자 세션의 값을 다시 검사할 설정 파일 없음/);
  // 차단된 모델은 목록에 있어도 거절한다.
  const blocked = withExtra({blocked: [{model: 'google/gemini-t-a', roles: ['reviewer'], reason: '시험 차단'}]});
  assert.equal(guard(blocked, GEMINI).code, 'extra-reviewer-invalid');
  // 작업자가 같은 계열 모델로 바뀌었으면 거절한다(자기 검수).
  const swapped = guard(settings, GEMINI, {reviewWorker: () => ({alive: true, model: 'google/gemini-t-z'})});
  assert.equal(swapped.code, 'extra-reviewer-family');
  assert.match(swapped.message, /같은 계열이다 — 자기 검수가 된다/);
  // 작업자를 확인하지 못하거나 검수 대상 기록이 없으면 통과시키지 않는다(계열 대조는 건너뛰지 않는다).
  assert.equal(guard(settings, GEMINI, {reviewWorker: () => { throw new Error('조회 실패'); }}).code, 'extra-reviewer-family');
  const noTarget = guard(settings, GEMINI, {extra: {reviewFor: undefined}});
  assert.equal(noTarget.code, 'extra-reviewer-family');
  assert.match(noTarget.message, /검수 대상\(reviewFor\)이 시작 기록에 없어/);
  // 강도·실행 인자만 다르면 경고로 통과한다.
  const warned = guard(settings, GEMINI, {cmdSuffix: ' --debug'});
  assert.equal(warned.result, 'warn');
  assert.equal(warned.code, 'effort-or-args');
  assert.equal(warned.ledger.extraReviewerIndex, 1);
});

test('10. 발령 검사: 프리셋에 검수자 값이 없어도 목록 항목이면 통과하고, 아니면 지정 프리셋만 거절한다', () => {
  const settings = withExtra();
  delete settings.presets.A.roles.reviewer;
  assert.equal(guard(settings, GEMINI).result, 'pass');
  assert.equal(guard(settings, GEMINI, {preset: 'A'}).ledger.code, 'extra-reviewer');
  assert.equal(guard(settings, GPT_B, {index: null}).result, 'skip', '활성 프리셋 + 번호 없는 검수자: 지금처럼 건너뜀');
  const noFallback = withExtra();
  delete noFallback.presets.A.roles.reviewer;
  delete noFallback.presets.A.fallback;
  const rejected = guard(noFallback, GPT_B, {index: null, preset: 'A'});
  assert.equal(rejected.code, 'settings-unreadable');
  assert.match(rejected.message, /프리셋 A의 reviewer 역할 값 없음/);
  const pinnedSession = guard(settings, GEMINI, {extra: {presetSource: 'review-for', settingsPreset: 'A'}});
  assert.equal(pinnedSession.ledger.code, 'extra-reviewer', '작업자가 고정한 프리셋을 이은 세션');
});

test('10b. 발령 검사(d604a3d9-2): 검수자 값이 빈 고정 프리셋에서도 대체 후보와 맞는 번호 없는 검수자는 경고로 통과, 아니면 거절', () => {
  const settings = baseSettings();
  delete settings.presets.A.roles.reviewer;
  const warned = guard(settings, GPT_B, {index: null, preset: 'A'});
  assert.equal(warned.result, 'warn');
  assert.equal(warned.code, 'fallback');
  assert.equal(warned.ledger.fallbackIndex, 2);
  assert.match(warned.warning, /프리셋 A reviewer 폴백 2번.*기본값 없음/);
  // 단독 카드 + 고정 프리셋 세션도 같다.
  const session = guard(settings, GPT_B, {index: null, extra: {presetSource: 'review-for', settingsPreset: 'A'}});
  assert.equal(session.code, 'fallback');
  // 대체 후보에 없는 모델은 검수자 값 없음으로 거절한다. 비교 모드 세션은 대체 후보를 보지 않는다.
  const rejected = guard(settings, GLM, {index: null, preset: 'A'});
  assert.equal(rejected.code, 'settings-unreadable');
  assert.match(rejected.message, /프리셋 A의 reviewer 역할 값 없음/);
  assert.equal(guard(settings, GPT_B, {index: null, extra: {compareMode: true, settingsPreset: 'A'}}).code, 'settings-unreadable');
});

test('10c. 발령 검사(d604a3d9-3): 프리셋 검수자 값이 목록 모델과 같아져도 추가 검수자 세션은 작업자 계열을 다시 본다', () => {
  const settings = withExtra();
  settings.presets.A.roles.reviewer = GLM;
  const same = {reviewWorker: () => ({alive: true, model: 'zai/glm-t-z'})};
  const rejected = guard(settings, GLM, same);
  assert.equal(rejected.code, 'extra-reviewer-family');
  assert.match(rejected.message, /같은 계열이다 — 자기 검수가 된다/);
  assert.equal(guard(settings, GLM).ledger.code, 'extra-reviewer', '작업자가 다른 계열이면 통과');
});

test('10d. 발령 검사(d604a3d9-4·5203e062-3): 막은 추가 검수자는 대체 후보 목록에 같은 모델이 있어도 거절한다', () => {
  const settings = withExtra({extraReviewers: [GEMINI], blocked: [{model: 'google/gemini-t-a', roles: ['reviewer'], reason: '시험 차단'}]});
  settings.presets.A.fallback.reviewer = [GPT_A, GEMINI];
  const rejected = guard(settings, GEMINI);
  assert.equal(rejected.result, 'reject');
  assert.equal(rejected.code, 'extra-reviewer-invalid');
  // 막기 전에는 통과한다.
  settings.blocked = [];
  assert.equal(guard(settings, GEMINI).ledger.code, 'extra-reviewer');
});

test('10e. 발령 검사(5203e062-1): 번호 없는 검수자(프리셋 전환 전 검수자 1·--fallback)는 목록과 대조하지 않는다', () => {
  // 프리셋이 바뀌어 옛 검수자 1(claude-t-opus)이 목록 항목과 같아져도 번호가 없으니 목록으로 통과시키지 않는다.
  const settings = withExtra({extraReviewers: [OPUS]});
  const old = guard(settings, OPUS, {index: null, extra: {reviewFor: undefined}});
  assert.equal(old.result, 'reject');
  assert.equal(old.code, 'runner-or-model');
  // --fallback으로 뜬 검수자는 목록에도 있어도 폴백으로 분류한다.
  const viaFallback = withExtra({extraReviewers: [GPT_B]});
  const warned = guard(viaFallback, GPT_B, {index: null});
  assert.equal(warned.code, 'fallback');
  assert.equal(warned.ledger.fallbackIndex, 2);
});

test('10f. 판 이름(d604a3d9-5): 영문 q-reviewer와 q-reviewer-2는 같은 판이고, 다른 판 세션은 바닥 PID 조회를 부르지 않는다', () => {
  for (const role of ['q-reviewer', 'q-reviewer-2', 'q-worker', 'q-worker-3']) assert.equal(reviewerBoard(role), 'q', role);
  assert.equal(reviewerBoard('a-b-reviewer-12'), 'a-b');
  assert.equal(reviewerBoard('t-검수자-2'), 't');
  assert.equal(reviewerBoard('t-검수자'), 't');
  assert.equal(reviewerBoard('plain'), null);
  assert.equal(reviewerBoard(undefined), null);
  const lastStart = (role, model, extra = {}) => ({kind: 'start', session: `kadan-${role}`, role, roleProfile: 'reviewer', model, ...extra});
  const entries = [lastStart('q-reviewer', 'gpt-t-a')];
  const asked = [];
  const identityOf = (session, generation) => { asked.push(session); return {model: 'gpt-t-a', launch: generation.at(-1)}; };
  const got = activeReviewerModels({entries, selfRole: 'q-reviewer-2', board: reviewerBoard('q-reviewer-2'), workerRole: 'q-worker', identityOf});
  assert.deepEqual([...got], [['gpt-t-a', 'q-reviewer']], '영문 이름도 같은 판으로 센다');
  // 다른 판 검수자가 많아도 이 작업자를 검수한 기록이 없으면 identityOf(바닥 조회)는 한 번도 안 불린다.
  asked.length = 0;
  const many = Array.from({length: 100}, (_, i) => lastStart(`o${i}-검수자`, `m${i}`, {reviewFor: {role: `o${i}-작업자`}}));
  assert.equal(activeReviewerModels({entries: many, selfRole: 'q-reviewer-2', board: 'q', workerRole: 'q-worker', identityOf}).size, 0);
  assert.equal(asked.length, 0);
  // 같은 작업자를 검수한 기록이 있는 다른 판 세션은 확인한다.
  const same = [lastStart('z-검수자', 'gpt-t-a', {reviewFor: {role: 'q-worker'}})];
  assert.equal(activeReviewerModels({entries: same, selfRole: 'q-reviewer-2', board: 'q', workerRole: 'q-worker', identityOf}).size, 1);
  assert.deepEqual(asked, ['kadan-z-검수자']);
});

test('11. 미리 보기: 추가 검수자 목록만 바뀌어도 다시 띄울 세션을 찾는다(즐겨찾기만 바뀌면 계산하지 않는다)', () => {
  const before = withExtra();
  const home = homeWith(before);
  const start = reviewerStart('t-검수자-2', GEMINI, {cmd: fillLaunchCommand(before, GEMINI)});
  const floor = {name: 'fake', alive: () => true, pid: () => '7', list: () => [{session: 'kadan-t-검수자-2', alive: true}]};
  const readEntries = () => [workerStart(), start];
  const write = value => fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(value));
  write({...before, favorites: [GPT_A]});
  assert.equal(previewAfterSettingsChange(home, before, {floor, readEntries}), null);
  write({...before, extraReviewers: [GLM]});
  const preview = previewAfterSettingsChange(home, before, {floor, readEntries});
  assert.equal(preview.relaunch.length, 1);
  assert.equal(preview.relaunch[0].role, 't-검수자-2');
  assert.equal(preview.relaunch[0].code, 'runner-or-model');
});

test('11b. 미리 보기(d604a3d9-7): 모델 차단만 바뀌어도 막힌 추가 검수자 세션을 찾는다', () => {
  const before = withExtra();
  const home = homeWith(before);
  const start = reviewerStart('t-검수자-2', GEMINI, {cmd: fillLaunchCommand(before, GEMINI), extraReviewerIndex: 1, launchSource: 'review-for'});
  const floor = {name: 'fake', alive: () => true, pid: () => '7', list: () => [{session: 'kadan-t-검수자-2', alive: true}]};
  const readEntries = () => [workerStart(), start];
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({...before, blocked: [{model: 'google/gemini-t-a', roles: ['reviewer'], reason: '시험 차단'}]}));
  const preview = previewAfterSettingsChange(home, before, {floor, readEntries});
  assert.equal(preview.relaunch.length, 1);
  assert.equal(preview.relaunch[0].code, 'extra-reviewer-invalid');
});

test('12. 재시작·다시 열기: 같은 모델로 다시 뜰 때만 목록 번호·검수 대상을 잇는다', () => {
  const start = {...reviewerStart('t-검수자-2', GEMINI), extraReviewerIndex: 1};
  const same = fillLaunchCommand(baseSettings(), GEMINI);
  assert.deepEqual(extraReviewerCarryCells(start, same), {extraReviewerIndex: 1, reviewFor: {role: WORKER}});
  assert.deepEqual(extraReviewerCarryCells(start, `${same} --resume x`), {extraReviewerIndex: 1, reviewFor: {role: WORKER}});
  assert.deepEqual(extraReviewerCarryCells(start, fillLaunchCommand(baseSettings(), GLM)), {}, '모델이 바뀐 재기동');
  assert.deepEqual(extraReviewerCarryCells({...start, extraReviewerIndex: undefined}, same), {}, '목록 세션이 아님');
  assert.deepEqual(extraReviewerCarryCells(reviewerStart('t-검수자', GPT_A), fillLaunchCommand(baseSettings(), GPT_A)), {});
});

test('13. restartRole: 같은 모델 재시작은 새 start 기록에 목록 번호를 잇는다', () => {
  const ID = '0197aaaa-1111-4222-8333-444455556666';
  const cmd = 'claude --model claude-t-opus --effort low --dangerously-skip-permissions';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-restart-')), homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-restart-user-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-restart-cwd-'));
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(homeDir, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID, tmux: 'kadan-x:@3.%3'}));
  fs.writeFileSync(path.join(homeDir, `.claude/projects/-x/${ID}.jsonl`), '{}');
  const role = 'x-검수자-2', session = `kadan-${role}`;
  const entries = [{kind: 'start', floor: 'tmux', role, session, cmd, cwd, panePid: '100', roleProfile: 'reviewer', by: 'boss',
    t: '2026-10-14T00:00:00Z', extraReviewerIndex: 3, reviewFor: {role: 'x-작업자'}}];
  let pid = '100';
  const floor = {name: 'tmux', alive: () => true, pid: () => pid, stop: () => {}, create: () => { pid = '200'; return {panePid: '200'}; }};
  const deps = {read: () => entries, record: entry => entries.push({t: new Date().toISOString(), ...entry}), pendingCards: () => [],
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), paneInfo: () => ({panePid: '100', location: 'kadan-x:@3.%3'}),
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: cmd}],
    openFiles: () => [], processStartedAt: () => 1000, readJson: file => JSON.parse(fs.readFileSync(file, 'utf8')), homeDir, beforeStop: () => {}};
  restartRole({home, role, session, flags: {}, floor, settings: settingsWith(), deps});
  const next = entries.at(-1);
  assert.equal(next.kind, 'start');
  assert.equal(next.extraReviewerIndex, 3);
  assert.deepEqual(next.reviewFor, {role: 'x-작업자'});
});

test('13b. reopenRole: 다시 열기도 새 start 기록에 목록 번호·검수 대상을 잇는다', () => {
  const ID = '0197aaaa-1111-4222-8333-444455556666', MODEL = 'claude-haiku-5-5';
  const cmd = `claude --model ${MODEL} --effort low --dangerously-skip-permissions`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-reopen-')), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-extra-reopen-cwd-'));
  const role = 'x-검수자-2', session = `kadan-${role}`;
  const start = {kind: 'start', floor: 'tmux', role, session, cmd, cwd, panePid: '100', roleProfile: 'reviewer', by: 'boss',
    outputLog: generationLog(session, 1), launchSource: 'review-for', extraReviewerIndex: 2, reviewFor: {role: 'x-작업자'}, t: '2026-11-10T00:00:00.000Z'};
  const entries = [start, {kind: 'stop', role, session, by: 'boss', conversation: ID, conversationStart: startDigest(start), t: '2026-11-10T01:00:00.000Z'}];
  let alive = false;
  const floor = {name: 'tmux', alive: () => alive, pid: () => '200', stop: () => { alive = false; }, create: () => { alive = true; return {panePid: '200'}; }};
  const deps = {read: () => entries, record: entry => entries.push({t: '2026-11-10T02:00:00.000Z', ...entry}),
    modelChoices: () => new Map([[MODEL, ['low']]]), windowPolicy: () => ({}), openWindow: () => ({method: 'manual'}),
    register: () => ({registered: false, reason: '이미 등록됨'}), pendingCards: () => [], exists: () => true, homeDir: home};
  reopenRole({home, role, session, floor, settings: settingsWith(), deps, hidden: false});
  const next = entries.at(-1);
  assert.equal(next.kind, 'start');
  assert.equal(next.reopenOf, startDigest(start));
  assert.equal(next.extraReviewerIndex, 2);
  assert.deepEqual(next.reviewFor, {role: 'x-작업자'});
});

test('13c. 강도가 있는 실행기 항목: 고른 명령·저장·발령 검사에 강도가 실린다', () => {
  const settings = withExtra({extraReviewers: [{...GLM, effort: 'max'}]});
  settings.runners.codex = {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"',
    models: ['gpt-t-a', 'gpt-t-b', 'zai/glm-t-a'].map(model => ({model, efforts: ['high', 'max']}))};
  settings.presets.A.roles.reviewer = {...GPT_A, effort: 'high'};
  const got = pick(settings, [workerStart()], 't-검수자-2');
  assert.equal(got.model, 'zai/glm-t-a');
  assert.equal(got.effort, 'max');
  assert.match(got.cmd, /model_reasoning_effort="max"/);
  // 저장: 모델이 받는 강도만 통한다. show는 강도를 그대로 싣는다.
  const home = homeWith(baseSettings({runners: settings.runners}));
  const records = [];
  const context = {home, by: 'kyle', record: entry => records.push(entry)};
  runnersCommand(['extra-reviewers'], {set: 'codex:zai/glm-t-a:max', revision: 5, reason: '시험'}, context);
  assert.deepEqual(readSettings(home).extraReviewers, [{...GLM, effort: 'max'}]);
  assert.equal(runnersCommand(['show'], {}, {home}).extraReviewers[0].effort, 'max');
  assert.throws(() => runnersCommand(['extra-reviewers'], {set: 'codex:zai/glm-t-a:low', revision: 6, reason: '시험'}, context), /지원하지 않는 강도: low/);
  // 발령 검사: 같은 강도 명령이면 통과(기록), 목록과 강도만 다르면 경고, 강도가 없는 명령 틀이었던 옛 세션은 그대로 경고다.
  const sameCmd = fillLaunchCommand(settings, {...GLM, effort: 'max'});
  assert.equal(guard(settings, GLM, {cmd: sameCmd}).ledger.code, 'extra-reviewer');
  // 다시 연 세션(KDN-TODO-428): 대화 이어 열기 인자만 더 붙었으면 틀에 따옴표가 있어도 같은 명령이다. 강도가 다르면 그대로 경고다.
  const TALK = '0197aaaa-1111-4222-8333-444455556666';
  assert.equal(guard(settings, GLM, {cmd: `${sameCmd} resume ${TALK}`}).ledger.code, 'extra-reviewer');
  assert.equal(guard(settings, GLM, {cmd: `${fillLaunchCommand(settings, {...GLM, effort: 'high'})} resume ${TALK}`}).code, 'effort-or-args');
  // 설정 명령 자체에 대화 번호가 있어도 설정 그대로 뜬 세션은 같은 명령이다(11240458-1).
  const fixed = structuredClone(settings);
  fixed.runners.codex.spawn += ` resume ${TALK}`;
  assert.equal(guard(fixed, GLM, {cmd: fillLaunchCommand(fixed, {...GLM, effort: 'max'})}).ledger.code, 'extra-reviewer');
  const other = guard(settings, GLM, {cmd: fillLaunchCommand(settings, {...GLM, effort: 'high'})});
  assert.equal(other.result, 'warn');
  assert.equal(other.code, 'effort-or-args');
  assert.equal(other.ledger.extraReviewerIndex, 1);
});

test('14. 한도 교대 안내: 같은 판 다른 활성 검수자가 쓰는 모델·차단 모델은 건너뛴다(종료·다른 판 제외)', () => {
  const runners = baseSettings().runners;
  const settings = withExtra({activePreset: 'main', presets: {main: {roles: {worker: SONNET, reviewer: GPT_A}, fallback: {reviewer: [GPT_A, GPT_B, GLM]}}}});
  settings.runners = runners;
  const cmd = value => fillLaunchCommand(settings, value);
  const mine = {kind: 'start', role: 't-검수자-2', session: 'kadan-t-검수자-2', cmd: cmd(GEMINI), roleProfile: 'reviewer',
    reviewFor: {role: WORKER, family: 'claude', model: 'claude-t-sonnet'}};
  const other = (role, value, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cmd: cmd(value), roleProfile: 'reviewer', ...extra});
  const alert = {kind: '한도', role: 't-검수자-2', session: 'kadan-t-검수자-2', line: "■ You've hit your usage limit. Try again at 3:00 PM."};
  const line = entries => limitFallbackLine({alert, entries, settings, ocx: null});
  // 같은 판 검수자가 gpt-t-a를 쓰면 대체 후보 1번(gpt-t-a)은 건너뛰고 2번(gpt-t-b).
  assert.match(line([mine, other('t-검수자', GPT_A)]), /^대체 후보 2번 있음 — .*--fallback 2 /);
  // 그 검수자가 종료됐거나 다른 판이면 1번이 그대로 나온다.
  assert.match(line([mine, other('t-검수자', GPT_A), {kind: 'stop', session: 'kadan-t-검수자'}]), /^대체 후보 1번 있음/);
  assert.match(line([mine, other('x-검수자', GPT_A, {reviewFor: {role: 'x-작업자'}})]), /^대체 후보 1번 있음/);
  // 둘 다 쓰는 중이면 3번(glm).
  assert.match(line([mine, other('t-검수자', GPT_A), other('t-검수자-3', GPT_B)]), /^대체 후보 3번 있음/);
  // 검수자 자리에서 막은 모델은 건너뛴다.
  settings.blocked = [{model: 'gpt-t-a', roles: ['reviewer'], reason: '시험 차단'}];
  assert.match(line([mine]), /^대체 후보 2번 있음/);
  // 후보가 모두 쓰는 중이면 줄이 없다.
  settings.blocked = [];
  assert.equal(line([mine, other('t-검수자', GPT_A), other('t-검수자-3', GPT_B), other('t-검수자-4', GLM)]), null);
});

test('14b. 한도 교대 안내(5203e062-4): 검수 대상 기록이 없는 검수자(1차 교대 후임 등)도 같은 판 활성 모델·차단 모델을 건너뛴다', () => {
  const runners = baseSettings().runners;
  const settings = withExtra({activePreset: 'main', presets: {main: {roles: {worker: SONNET, reviewer: GPT_A}, fallback: {reviewer: [GPT_A, GPT_B, GLM]}}}});
  settings.runners = runners;
  const cmd = value => fillLaunchCommand(settings, value);
  const mine = {kind: 'start', role: 'q-reviewer-2', session: 'kadan-q-reviewer-2', cmd: cmd(GEMINI), roleProfile: 'reviewer'};
  const other = (role, value, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cmd: cmd(value), roleProfile: 'reviewer', ...extra});
  const alert = {kind: '한도', role: 'q-reviewer-2', session: 'kadan-q-reviewer-2', line: "■ You've hit your usage limit. Try again at 3:00 PM."};
  const line = entries => limitFallbackLine({alert, entries, settings, ocx: null});
  assert.match(line([mine]), /^대체 후보 1번 있음 — .*--fallback 1 /);
  // 영문 이름이라 판 절단이 어긋나던 q-reviewer가 gpt-t-a를 쓰면 1번은 건너뛴다. 다른 판은 영향 없다.
  assert.match(line([mine, other('q-reviewer', GPT_A)]), /^대체 후보 2번 있음/);
  assert.match(line([mine, other('r-reviewer', GPT_A)]), /^대체 후보 1번 있음/);
  assert.match(line([mine, other('q-reviewer', GPT_A), other('q-reviewer-3', GPT_B)]), /^대체 후보 3번 있음/);
  settings.blocked = [{model: 'gpt-t-a', roles: ['reviewer'], reason: '시험 차단'}];
  assert.match(line([mine]), /^대체 후보 2번 있음/);
  assert.match(line([mine]), /계열이 같아지지 않는지 확인/, '검수 대상을 모르면 계열 확인 안내가 그대로 붙는다');
});

test('14c. 예약(d604a3d9-1): 같은 판·같은 작업자의 살아 있는 예약은 건너뛰고, 만료·죽은 PID·다른 판·자기 예약은 무시한다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extra-reviewers-picks-'));
  const file = path.join(home, '.extra-reviewer-picks.json');
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const now = Date.now();
  const entry = (role, model, patch = {}) => ({role, workerRole: WORKER, model, pid: process.pid, at: now, ...patch});
  fs.writeFileSync(file, JSON.stringify([
    entry('t-검수자-2', 'm-live'), entry('t-검수자-5', 'm-old', {at: now - PICK_TTL_MS - 1}), entry('t-검수자-6', 'm-dead', {pid: dead}),
    entry('x-검수자-2', 'm-other', {workerRole: 'x-작업자'}), entry('t-검수자-9', 'm-self'),
  ]));
  let seen;
  const got = reserveExtraReviewerPick({home, role: 't-검수자-9', workerRole: WORKER, board: 't', pick: reserved => { seen = reserved; return {model: 'm-new'}; }});
  assert.equal(got.model, 'm-new');
  assert.deepEqual([...seen], [['m-live', 't-검수자-2']]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.map(item => item.role).sort(), ['t-검수자-2', 't-검수자-9', 'x-검수자-2'], '만료·죽은 PID 예약은 정리되고 자기 이전 예약은 새 값으로 바뀐다');
  assert.equal(saved.find(item => item.role === 't-검수자-9').model, 'm-new');
  // pick이 던지면 예약하지 않고 잠금도 남기지 않는다.
  assert.throws(() => reserveExtraReviewerPick({home, role: 't-검수자-7', workerRole: WORKER, board: 't', pick: () => { throw new Error('후보 없음'); }}), /후보 없음/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).some(item => item.role === 't-검수자-7'), false);
  assert.equal(fs.existsSync(path.join(home, '.extra-reviewer-pick-lock')), false);
  // 해제는 이 프로세스의 예약만 지운다.
  releaseExtraReviewerPicks();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(item => item.role).sort(), ['t-검수자-2', 'x-검수자-2']);
  // 60초 넘게 남은 잠금은 쥔 프로세스가 죽은 것이라 치우고 다시 얻는다.

  const lock = path.join(home, '.extra-reviewer-pick-lock');
  fs.mkdirSync(lock);
  const long = new Date(now - STALE_LOCK_MS - 5000);
  fs.utimesSync(lock, long, long);
  assert.equal(reserveExtraReviewerPick({home, role: 't-검수자-3', workerRole: WORKER, board: 't', pick: () => ({model: 'm-3'})}).model, 'm-3');
  releaseExtraReviewerPicks();
});

// 검수자 1과 둘째 이상 검수자를 같은 잠금·예약으로 고른다. 추가 목록의 첫 항목이 검수자 1의 1순위(gpt-t-a)와 같은 설정이다.
const overlap = (patch = {}) => withExtra({extraReviewers: [GPT_A, GEMINI], ...patch});
function pickRig(settings = overlap(), workerExtra = {}) {
  const home = homeWith(settings), entries = [workerStart(workerExtra)], lock = path.join(home, '.extra-reviewer-pick-lock');
  const file = path.join(home, '.extra-reviewer-picks.json'), locked = [];
  const floor = {alive: () => true, pid: session => entries.findLast(entry => entry.session === session)?.panePid};
  const choose = (role, more = {}) => pickReviewerLaunch({home, role, settings, floor, workerRole: WORKER, workerSession: `kadan-${WORKER}`, currentPid: '41',
    readEntries: () => { locked.push(fs.existsSync(lock)); return entries; }, ...more});
  const reserve = (...list) => fs.writeFileSync(file, JSON.stringify(list.map(([role, model]) =>
    ({role, workerRole: WORKER, model, pid: process.pid, at: Date.now()}))));
  const reserved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map(({role, model}) => [role, model]) : null);
  return {home, entries, locked, choose, reserve, reserved};
}

test('KDN-TODO-090: 동시에 뜨는 검수자 1과 검수자-2는 누가 먼저 골라도 서로 다른 모델을 고른다', () => {
  // 둘 다 아직 시작 기록이 없는 사이: 예약만으로 서로를 본다.
  const first = pickRig();
  assert.equal(first.choose('t-검수자').model, 'gpt-t-a');
  assert.deepEqual(first.reserved(), [['t-검수자', 'gpt-t-a']]);
  assert.equal(first.choose('t-검수자-2').model, 'google/gemini-t-a');
  releaseExtraReviewerPicks();
  const second = pickRig();
  assert.equal(second.choose('t-검수자-2').model, 'gpt-t-a');
  const basic = second.choose('t-검수자');
  assert.deepEqual([basic.model, basic.fallbackIndex], ['gpt-t-b', 2]);
  assert.match(basic.reviewFor.skipped.join('; '), /gpt-t-a: 같은 판 검수자\(t-검수자-2\)가 이미 사용 중/);
  releaseExtraReviewerPicks();
});

test('KDN-TODO-090: 동시에 뜨는 추가 검수자가 없으면 검수자 1은 지금과 같은 값을 고르고 새로 거절되지 않는다', () => {
  const chosen = (rig, more) => { try { return rig.choose('t-검수자', more).model; } finally { releaseExtraReviewerPicks(); } };
  // 이미 떠 있는 검수자-2가 같은 모델을 쓰는 것(차례로 띄우기)은 지금처럼 보지 않는다.
  const running = pickRig(); running.entries.push(reviewerStart('t-검수자-2', GPT_A));
  assert.equal(chosen(running), 'gpt-t-a');
  // 다른 이름의 기본 검수자 예약, 다른 판의 예약은 무시한다.
  const others = pickRig(); others.reserve(['t-검수자-1', 'gpt-t-a']);
  assert.equal(chosen(others), 'gpt-t-a');
  // 피할 다른 후보가 없으면 거절하지 않고 1순위를 그대로 쓴다.
  const settings = overlap(); settings.presets.A.fallback.reviewer = [GPT_A];
  const only = pickRig(settings); only.reserve(['t-검수자-2', 'gpt-t-a']);
  assert.equal(chosen(only), 'gpt-t-a');
  // 비교 모드 작업자의 검수자는 비교 프리셋 1순위여야 귀속이 남는다: 예약이 있어도 바꾸지 않는다.
  const compare = pickRig(overlap(), {compareMode: true, settingsPreset: 'A', pickId: 'p1'}); compare.reserve(['t-검수자-2', 'gpt-t-a']);
  assert.equal(chosen(compare), 'gpt-t-a');
  // 추가 목록이 비었으면 예약·잠금을 쓰지 않는다.
  const empty = pickRig(baseSettings());
  assert.equal(chosen(empty), 'gpt-t-a');
  assert.deepEqual([empty.reserved(), empty.locked], [null, [false]]);
});

test('11240458-4: 검수자 1이 원장을 읽고 잠금을 얻는 사이 검수자-2가 시작 기록을 남기고 예약을 풀어도 다른 모델을 고른다', () => {
  // between: 검수자 1의 첫 읽기 직후에 일어나는 일. 읽을 때마다 그때의 원장을 새 배열로 준다(실제 읽개와 같다).
  const race = (rig, between) => {
    let calls = 0;
    try {
      return rig.choose('t-검수자', {readEntries: () => {
        const view = [...rig.entries];
        if (++calls === 1) between(rig);
        return view;
      }});
    } finally { releaseExtraReviewerPicks(); }
  };
  const startSecond = rig => {
    const second = rig.choose('t-검수자-2');
    assert.equal(second.model, 'gpt-t-a');
    rig.entries.push(reviewerStart('t-검수자-2', GPT_A, {reviewFor: second.reviewFor, extraReviewerIndex: second.extraReviewerIndex}));
    releaseExtraReviewerPicks();
  };
  const got = race(pickRig(), startSecond);
  assert.deepEqual([got.model, got.fallbackIndex], ['gpt-t-b', 2]);
  assert.match(got.reviewFor.skipped.join('; '), /gpt-t-a: 같은 판 검수자\(t-검수자-2\)가 이미 사용 중/);
  // 그 사이 뜬 것이 다른 판·다른 작업자의 검수자이거나, 이미 떠 있던 검수자-2에 다시 친 start(명령 없음)거나, 뜨자마자 꺼졌으면 피하지 않는다.
  const add = (...entries) => rig => { rig.entries.push(...entries); };
  const again = {kind: 'start', session: 'kadan-t-검수자-2', role: 't-검수자-2', panePid: '7', roleProfile: 'reviewer'};
  assert.equal(race(pickRig(), add(reviewerStart('x-검수자-2', GPT_A, {reviewFor: {role: 'x-작업자'}}))).model, 'gpt-t-a');
  const running = pickRig(); running.entries.push(reviewerStart('t-검수자-2', GPT_A));
  assert.equal(race(running, add(again)).model, 'gpt-t-a');
  assert.equal(race(pickRig(), add(reviewerStart('t-검수자-2', GPT_A), {kind: 'stop', session: 'kadan-t-검수자-2', role: 't-검수자-2'})).model, 'gpt-t-a');
  // 피할 다른 후보가 없으면 거절하지 않는다.
  const only = overlap(); only.presets.A.fallback.reviewer = [];
  assert.equal(race(pickRig(only), startSecond).model, 'gpt-t-a');
});

// 실제 cmdStart를 가짜 바닥에서 돌린다. 검수자 1의 명령은 원장을 읽은 뒤 작업자 PID를 조회하고 나서 모델을 고른다.
test('3ca6e468-1: 검수자 1의 명령이 원장을 처음 읽은 뒤 뜬 검수자-2는 피하고, 명령 전부터 떠 있던 검수자-2는 보지 않는다', () => {
  const launched = order => {
    const home = homeWith(overlap()), first = 't-검수자', second = 't-검수자-2', worker = `kadan-${WORKER}`;
    const pids = new Map([[worker, '41']]);
    const env = {KADAN_HOME: home, KADAN_SOCKET: `extra-reviewers-none-${process.pid}`, KADAN_WINDOW: 'none', KADAN_ALT_CHECK_MS: '0',
      KADAN_ROLE: undefined, TMUX: undefined, TMUX_PANE: undefined};
    const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    const setEnv = values => { for (const [key, value] of Object.entries(values)) value === undefined ? delete process.env[key] : process.env[key] = value; };
    const saved = {...floor}, unexpected = () => { throw new Error('부르지 않아야 할 바닥 호출'); };
    const start = role => cmdStart([role], {profile: 'reviewer', for: WORKER, hidden: true, 'no-prompt': true});
    let pending = order === 'during';
    appendLedger(workerStart(), home);
    try {
      setEnv(env);
      Object.assign(floor, {alive: session => pids.has(session), list: () => [...pids.keys()].map(session => ({session, alive: true})),
        pid: session => {
          if (pending && session === worker) { pending = false; start(second); }
          return pids.get(session);
        },
        create: ({role, session}) => { pids.set(session, role === first ? '42' : '43'); return {panePid: pids.get(session)}; },
        send: unexpected, sendEnter: unexpected, stop: unexpected, read: unexpected});
      if (order === 'before') start(second);
      start(first);
    } finally { Object.assign(floor, saved); setEnv(before); releaseExtraReviewerPicks(); }
    return readLedger(home).filter(entry => entry.kind === 'start' && entry.roleProfile === 'reviewer').map(entry => [entry.role, entry.model]);
  };
  assert.deepEqual(launched('during'), [['t-검수자-2', 'gpt-t-a'], ['t-검수자', 'gpt-t-b']]);
  assert.deepEqual(launched('before'), [['t-검수자-2', 'gpt-t-a'], ['t-검수자', 'gpt-t-a']]);
});

test('KDN-TODO-092: 원장은 예약 잠금 전에 읽어 두고, 잠금 안에서는 그 뒤에 붙은 줄만 이어 읽는다', () => {
  for (const role of ['t-검수자', 't-검수자-2']) {
    const rig = pickRig();
    rig.choose(role);
    assert.deepEqual(rig.locked, [false, true], role);
    releaseExtraReviewerPicks();
  }
  // 실제 원장: 잠금 안의 두 번째 읽기는 앞서 읽은 사건 객체를 그대로 쓰고(다시 해석하지 않음) 그 사이 붙은 시작 기록도 본다.
  const rig = pickRig(), reader = createReadAhead(rig.home), views = [];
  appendLedger(rig.entries[0], rig.home);
  const got = rig.choose('t-검수자-2', {readEntries: () => {
    views.push(reader.readEntries());
    if (views.length === 1) appendLedger(reviewerStart('t-검수자', GPT_A), rig.home);
    return views.at(-1);
  }, floor: {alive: () => true, pid: session => (session === 'kadan-t-검수자' ? '7' : '41')}});
  releaseExtraReviewerPicks();
  assert.deepEqual(views.map(view => view.length), [1, 2]);
  assert.equal(views[1][0], views[0][0]);
  assert.equal(got.model, 'google/gemini-t-a', '읽어 둔 뒤 뜬 검수자 1의 모델을 피한다');
});

test('KDN-TODO-092: 예약 파일을 쓰다 죽은 프로세스의 임시 파일만 치운다', () => {
  const rig = pickRig(), dead = spawnSync(process.execPath, ['-e', '0']).pid, name = pid => `.extra-reviewer-picks.json.${pid}.tmp`;
  const keep = [name(process.ppid), name('abc'), `.runner-settings.json.${dead}.tmp`, 'other.tmp'];
  for (const file of [name(dead), ...keep]) fs.writeFileSync(path.join(rig.home, file), '[');
  rig.choose('t-검수자-2');
  releaseExtraReviewerPicks();
  assert.deepEqual(fs.readdirSync(rig.home).filter(file => file.endsWith('.tmp')).sort(), [...keep].sort());
});

// 실제 CLI: 가짜 실행기(sleep)와 격리 tmux 소켓. 운영 홈·소켓에 닿지 않고, 끝나면 만든 소켓만 닫는다.
test('15. 실제 CLI: 검수자 1·2·3·4가 목록·대체 후보를 따라 뜨고, 종료 검수자 제외·--as 우선·빈 목록 유지·전부 탈락 시 세션 0', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extra-reviewers-cli-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['codex', 'claude', 'agy']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  const file = path.join(home, 'runner-settings.json');
  const settings = withExtra();
  const write = value => fs.writeFileSync(file, JSON.stringify(value));
  write(settings);
  const socket = `extra-reviewers-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_ALT_CHECK_MS: '0'};
  delete env.TMUX; delete env.TMUX_PANE;
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding: 'utf8', timeout: 20000});
  const ok = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result; };
  const reviewer = (role, ...more) => ok('start', role, '--hidden', '--no-prompt', '--profile', 'reviewer', '--for', WORKER, ...more);
  const started = role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role);
  try {
    ok('start', WORKER, '--hidden', '--no-prompt', '--profile', 'worker');
    reviewer('t-검수자');
    assert.equal(started('t-검수자').model, 'gpt-t-a');
    assert.equal(started('t-검수자').extraReviewerIndex, undefined);
    reviewer('t-검수자-2');
    const second = started('t-검수자-2');
    assert.equal(second.model, 'google/gemini-t-a');
    assert.equal(second.extraReviewerIndex, 1);
    assert.equal(second.launchSource, 'review-for');
    assert.equal(second.reviewFor.model, 'claude-t-sonnet');
    assert.deepEqual(second.runnerChoice, {runner: 'agy', model: 'google/gemini-t-a'});
    assert.equal(second.settingsRevision, 5);
    reviewer('t-검수자-3');
    assert.equal(started('t-검수자-3').model, 'zai/glm-t-a');
    assert.equal(started('t-검수자-3').extraReviewerIndex, 2);
    reviewer('t-검수자-4');
    const fourth = started('t-검수자-4');
    assert.equal(fourth.model, 'gpt-t-b');
    assert.equal(fourth.fallbackIndex, 2);
    assert.equal(fourth.extraReviewerIndex, undefined);
    assert.match(fourth.reviewFor.skipped.join('; '), /claude-t-opus: 작업자와 같은 계열/);
    // 종료한 검수자-2의 gemini는 다시 쓸 수 있다.
    ok('stop', 't-검수자-2');
    reviewer('t-검수자-5');
    assert.equal(started('t-검수자-5').model, 'google/gemini-t-a');
    // --as 명시가 목록보다 우선한다.
    reviewer('t-검수자-6', '--as', 'codex:gpt-t-b');
    assert.equal(started('t-검수자-6').model, 'gpt-t-b');
    assert.equal(started('t-검수자-6').overrideKind, 'as');
    assert.equal(started('t-검수자-6').extraReviewerIndex, undefined);
    // 목록이 비면 지금처럼 프리셋의 검수자 1순위(같은 판이 이미 써도 건너뛰지 않는다).
    const emptied = structuredClone(settings);
    delete emptied.extraReviewers;
    write(emptied);
    reviewer('t-검수자-7');
    assert.equal(started('t-검수자-7').model, 'gpt-t-a');
    assert.equal(started('t-검수자-7').extraReviewerIndex, undefined);
    // 목록의 유일한 항목이 작업자와 같은 계열이고 대체 후보도 없으면 거절(종료 2)하고 세션·원장 기록을 만들지 않는다.
    const none = withExtra({extraReviewers: [OPUS]});
    none.presets.A.fallback.reviewer = [];
    write(none);
    const refused = run('start', 't-검수자-8', '--hidden', '--no-prompt', '--profile', 'reviewer', '--for', WORKER);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /추가 검수자 없음/);
    assert.equal(started('t-검수자-8'), undefined);
    assert.notEqual(spawnSync('tmux', ['-L', socket, 'has-session', '-t', '=kadan-t-검수자-8'], {env}).status, 0);
  } finally { spawnSync('tmux', ['-L', socket, 'kill-server'], {env}); }
});

test('15b. 실제 CLI(d604a3d9-1): 검수자-2·검수자-3·검수자-4를 동시에 띄워도 서로 다른 모델을 고른다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extra-reviewers-par-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['codex', 'claude', 'agy']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(withExtra({extraReviewers: [GEMINI, GLM, GPT_B]})));
  const socket = `extra-reviewers-par-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_ALT_CHECK_MS: '0'};
  delete env.TMUX; delete env.TMUX_PANE;
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const sync = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding: 'utf8', timeout: 20000});
  const later = (...args) => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', status => resolve({status, err}));
  });
  try {
    for (const args of [[WORKER, '--profile', 'worker'], ['t-검수자', '--profile', 'reviewer', '--for', WORKER]]) {
      const done = sync('start', ...args, '--hidden', '--no-prompt');
      assert.equal(done.status, 0, done.stderr);
    }
    const roles = ['t-검수자-2', 't-검수자-3', 't-검수자-4'];
    const results = await Promise.all(roles.map(role => later('start', role, '--hidden', '--no-prompt', '--profile', 'reviewer', '--for', WORKER)));
    results.forEach(result => assert.equal(result.status, 0, result.err));
    const picked = roles.map(role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role).model);
    assert.equal(new Set(picked).size, 3, `서로 다른 모델이어야 한다: ${picked}`);
    assert.deepEqual([...picked].sort(), ['google/gemini-t-a', 'gpt-t-b', 'zai/glm-t-a']);
    const left = path.join(home, '.extra-reviewer-picks.json');
    assert.deepEqual(fs.existsSync(left) ? JSON.parse(fs.readFileSync(left, 'utf8')) : [], [], '시작이 끝나면 예약은 남지 않는다');
    assert.equal(fs.existsSync(path.join(home, '.extra-reviewer-pick-lock')), false);
  } finally { spawnSync('tmux', ['-L', socket, 'kill-server'], {env}); }
});

test('15c. 실제 CLI(KDN-TODO-090): 검수자 1과 검수자-2를 동시에 띄워도 서로 다른 모델을 고른다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extra-reviewers-one-two-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['codex', 'claude', 'agy']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(overlap()));
  const socket = `extra-reviewers-one-two-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_ALT_CHECK_MS: '0'};
  delete env.TMUX; delete env.TMUX_PANE;
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const sync = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding: 'utf8', timeout: 20000});
  const later = (...args) => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', status => resolve({status, err}));
  });
  try {
    const worker = sync('start', WORKER, '--profile', 'worker', '--hidden', '--no-prompt');
    assert.equal(worker.status, 0, worker.stderr);
    const roles = ['t-검수자', 't-검수자-2'];
    const results = await Promise.all(roles.map(role => later('start', role, '--hidden', '--no-prompt', '--profile', 'reviewer', '--for', WORKER)));
    results.forEach(result => assert.equal(result.status, 0, result.err));
    const picked = roles.map(role => readLedger(home).findLast(entry => entry.kind === 'start' && entry.role === role).model);
    assert.equal(new Set(picked).size, 2, `서로 다른 모델이어야 한다: ${picked}`);
    const left = path.join(home, '.extra-reviewer-picks.json');
    assert.deepEqual(fs.existsSync(left) ? JSON.parse(fs.readFileSync(left, 'utf8')) : [], [], '시작이 끝나면 예약은 남지 않는다');
    assert.equal(fs.existsSync(path.join(home, '.extra-reviewer-pick-lock')), false);
  } finally { spawnSync('tmux', ['-L', socket, 'kill-server'], {env}); }
});
