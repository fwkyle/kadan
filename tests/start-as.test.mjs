// `--as 실행기:모델[:강도]` — 띄울 때 등록 모델 바로 고르기(프리셋 분리 PR A). 감독이 고정한 기대값 표의 행 번호(A1~A18)를 시험 이름에 넣었다.
// 이 파일은 함수 수준 시험이다(가짜 바닥·직접 만든 시작 기록). 실물 CLI + 격리 tmux는 tests/start-as-cli.test.mjs.
// 새 모듈(src/start-as.mjs)과 새 함수는 필요한 시험 안에서만 불러온다 — "지금과 같다" 시험이 새 코드 없이도 돌아야 한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {storagePath} from '../src/storage.mjs';
import {launchFor, readSettings} from '../src/runner-settings.mjs';
import {inspectCardSendIdentity} from '../src/ai-identity.mjs';
import {inspectDispatchRunnerGuard} from '../src/dispatch-runner-guard.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {launchOrigin} from '../src/cli-family.mjs';
import {relaunchLines, relaunchPreview} from '../src/relaunch-preview.mjs';
import {calculateCompareReport} from '../src/compare-report.mjs';
import {cmdSuper} from '../src/commands/super.mjs';
import {CMD, asHome, asSettings, asStart, c} from './helpers/start-as-fixture.mjs';

const settingsOf = (change = () => {}) => { const value = asSettings(); change(value); return readSettings(asHome(value)); };
const startAs = () => import('../src/start-as.mjs');

test('A1 --as 문법: 실행기:모델[:강도] 하나만 받고 쉼표·빈 칸·남는 칸은 거절한다', async () => {
  const {parseAsSpec} = await startAs();
  assert.deepEqual(parseAsSpec('codex:gpt-t-sol:high'), {runner: 'codex', model: 'gpt-t-sol', effort: 'high'});
  assert.deepEqual(parseAsSpec('agy:gem-t-high'), {runner: 'agy', model: 'gem-t-high'});
  assert.deepEqual(parseAsSpec(' agy:gem-t-high '), {runner: 'agy', model: 'gem-t-high'});
  for (const bad of ['codex:gpt-t-sol:high,claude:claude-t-fable:high', 'codex:gpt-t-sol:high,', ',codex:gpt-t-sol', 'codex', 'codex:', ':gpt-t-sol',
    'codex:gpt-t-sol:high:extra', 'codex::high', '', '   ', true, undefined, ['codex:gpt-t-sol:high', 'agy:gem-t-high']])
    assert.throws(() => parseAsSpec(bad), /--as/, JSON.stringify(bad));
});

test('A2 --as 검사: 등록 밖 실행기·모델, 강도 없음·틀림·불필요, 막은 모델을 자리 저장과 같은 판정으로 거절한다', async () => {
  const {launchAs} = await startAs();
  const settings = settingsOf();
  assert.throws(() => launchAs(settings, 'worker', c('nope', 'gpt-t-sol', 'high')), /등록되지 않은 실행기: nope/);
  assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-t-none', 'high')), /codex에서 고를 수 없는 모델: gpt-t-none/);
  assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-t-sol')), /지원하지 않는 강도: \(없음\) — 가능: low\/medium\/high/);
  assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-t-sol', 'max')), /지원하지 않는 강도: max — 가능: low\/medium\/high/);
  assert.throws(() => launchAs(settings, 'worker', c('agy', 'gem-t-high', 'high')), /agy은 강도를 받지 않는다/);
  assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-t-blocked', 'high')), /정책으로 막은 모델: gpt-t-blocked — 시험 차단/);
  // 역할별 차단: 검수자에게만 막은 모델은 검수자 프로필에서만 걸린다.
  assert.throws(() => launchAs(settings, 'reviewer', c('codex', 'gpt-t-revblock', 'high')), /정책으로 막은 모델: gpt-t-revblock/);
  assert.equal(launchAs(settings, 'worker', c('codex', 'gpt-t-revblock', 'high')).model, 'gpt-t-revblock');
  // 설정 대상 프로필(worker|reviewer|conductor|super)만 받는다.
  assert.throws(() => launchAs(settings, 'secretary', c('codex', 'gpt-t-sol', 'high')), /--profile worker\|reviewer\|conductor\|super/);
  assert.throws(() => launchAs(null, 'worker', c('codex', 'gpt-t-sol', 'high')), /실행 모델 설정이 없다/);
});

test('A3 --as 조립: 같은 실행기·모델·강도를 설정값으로 띄울 때의 명령과 바이트까지 같다', async () => {
  const {launchAs} = await startAs();
  for (const [profile, choice] of [['worker', c('claude', 'claude-t-fable', 'high')], ['reviewer', c('codex', 'gpt-t-astra', 'medium')],
    ['conductor', c('agy', 'gem-t-xhigh')], ['super', c('omo', 'omo-t-a', 'low')]]) {
    const settings = settingsOf(value => { value.presets.B.roles[profile] = choice; });
    const viaSettings = launchFor(settings, profile), viaAs = launchAs(settingsOf(), profile, choice);
    assert.equal(viaAs.cmd, viaSettings.cmd, profile);
    assert.deepEqual({runner: viaAs.runner, model: viaAs.model, effort: viaAs.effort}, {runner: choice.runner, model: choice.model, effort: choice.effort});
    assert.equal(viaAs.revision, 9);
  }
});

test('A4 --as 다시 읽어 대조: 조립한 명령에서 읽은 실행기·모델이 고른 값과 다르면 띄우기 전에 거절한다', async () => {
  const {launchAs} = await startAs();
  // odd 실행기: 등록은 됐지만 틀이 모델을 --model로 싣지 않아 시작 명령에서 모델이 읽히지 않는다(카드 발령이 세션을 못 알아본다).
  assert.throws(() => launchAs(settingsOf(), 'worker', c('odd', 'gpt-t-odd')), /--as 거절: 조립한 명령에서 고른 실행기·모델\(odd · gpt-t-odd\)을 다시 읽지 못했다/);
  // 틀이 다른 모델을 박아 두면 읽은 모델이 고른 값과 다르다.
  const fixed = settingsOf(value => { value.runners.agy.spawn = 'agy --model gem-t-xhigh --note {model}'; });
  assert.throws(() => launchAs(fixed, 'worker', c('agy', 'gem-t-high')), /--as 거절: 조립한 명령에서 고른 실행기·모델/);
});

// 검수자 --for --as: 작업자 시작 기록을 직접 만들어 선택 함수만 본다.
const workerEntry = (extra = {}) => ({kind: 'start', floor: 'tmux', role: 'wk', session: 'kadan-wk', panePid: '50', roleProfile: 'worker',
  cmd: CMD.astra, launchSource: 'settings', settingsPreset: 'B', ...extra});
const forAs = async (settings, worker, choice) => {
  const {reviewerLaunchAs} = await import('../src/reviewer-launch.mjs');
  return reviewerLaunchAs({settings, entries: [worker], workerRole: 'wk', workerSession: 'kadan-wk', currentPid: '50', choice});
};

test('A8 검수자 --for --as: 프리셋에 검수자 값이 없어도 고르고, 작업자와 같은 계열·모르는 계열·등록 밖·차단은 거절한다', async () => {
  const noReviewer = settingsOf(value => { delete value.presets.B.roles.reviewer; delete value.presets.B.fallback; });
  const picked = await forAs(noReviewer, workerEntry(), c('claude', 'claude-t-fable', 'high'));
  assert.equal(picked.cmd, CMD.fable);
  assert.deepEqual([picked.runner, picked.model, picked.effort], ['claude', 'claude-t-fable', 'high']);
  assert.deepEqual({role: picked.reviewFor.role, session: picked.reviewFor.session, panePid: picked.reviewFor.panePid, model: picked.reviewFor.model,
    family: picked.reviewFor.family, reviewerModel: picked.reviewFor.reviewerModel, reviewerFamily: picked.reviewFor.reviewerFamily},
    {role: 'wk', session: 'kadan-wk', panePid: '50', model: 'gpt-t-astra', family: 'gpt', reviewerModel: 'claude-t-fable', reviewerFamily: 'claude'});
  assert.match(picked.reviewFor.reason, /gpt-t-astra\(gpt\).*claude/);
  for (const key of ['presetSource', 'settingsPreset', 'presetWorkKey', 'compareMode', 'pickId']) assert.equal(key in picked, false, key);
  const settings = settingsOf();
  await assert.rejects(() => forAs(settings, workerEntry(), c('codex', 'gpt-t-sol', 'high')), /검수자 시작 거절: .*작업자와 같은 계열\(gpt\)/);
  const unknown = settingsOf(value => { delete value.families.omot; });
  await assert.rejects(() => forAs(unknown, workerEntry(), c('omo', 'omo-t-a', 'low')), /검수자 시작 거절: .*계열을 모른다/);
  await assert.rejects(() => forAs(settings, workerEntry(), c('claude', 'claude-t-none', 'high')), /고를 수 없는 모델: claude-t-none/);
  await assert.rejects(() => forAs(settings, workerEntry({cmd: CMD.workerB}), c('codex', 'gpt-t-revblock', 'high')), /정책으로 막은 모델: gpt-t-revblock/);
  // 작업자 쪽 확인은 지금 --for와 같다: 작업자 계열을 모르면 거절.
  await assert.rejects(() => forAs(unknown, workerEntry({cmd: CMD.omo}), c('claude', 'claude-t-fable', 'high')), /작업자 omo-t-a의 계열을 모른다/);
});

test('A8 검수자 --for --as의 프리셋 출처 칸: 고정 프리셋 작업자면 세 칸을 잇고, 비교 모드 작업자면 settingsPreset만 적는다', async () => {
  const settings = settingsOf(), choice = c('claude', 'claude-t-fable', 'high');
  const pinned = await forAs(settings, workerEntry({settingsPreset: 'P', presetSource: 'work', presetWorkKey: 'repo/w1'}), choice);
  assert.deepEqual([pinned.presetSource, pinned.settingsPreset, pinned.presetWorkKey], ['review-for', 'P', 'repo/w1']);
  const byPreset = await forAs(settings, workerEntry({settingsPreset: 'Q', presetSource: 'preset'}), choice);
  assert.deepEqual([byPreset.presetSource, byPreset.settingsPreset, 'presetWorkKey' in byPreset], ['review-for', 'Q', false]);
  const compare = await forAs(settings, workerEntry({settingsPreset: 'Q', compareMode: true, pickId: 'pick-1'}), choice);
  assert.equal(compare.settingsPreset, 'Q');
  for (const key of ['presetSource', 'presetWorkKey', 'compareMode', 'pickId']) assert.equal(key in compare, false, key);
});

// 발령 검사: 시작 기록 하나로 세션 신원을 만들고 검사 함수만 부른다.
function guard({start, settings = asSettings(), home = asHome(settings), ...options}) {
  const identity = inspectCardSendIdentity({entries: [start], session: start.session, currentPid: start.panePid});
  assert.equal(identity.ok, true, identity.message);
  return inspectDispatchRunnerGuard({home, role: start.role, session: start.session, profile: start.roleProfile, identity, ...options});
}
// --as 검수자의 시작 기록에는 늘 검수 대상(reviewFor)이 있다(검수자 --as는 --for 없이는 못 띄운다).
const REVIEW_FOR = {role: 'wk', session: 'kadan-wk', panePid: '50', model: 'gpt-t-astra', family: 'gpt', reviewerModel: 'claude-t-fable', reviewerFamily: 'claude'};
const reviewerAs = (extra = {}) => asStart({role: 'rv', profile: 'reviewer', choice: c('claude', 'claude-t-fable', 'high'), cmd: CMD.fable,
  extra: {reviewFor: REVIEW_FOR, ...extra}});

test('A11 발령 검사: --as로 뜬 작업자·검수자는 프리셋 값과 달라도, 값이 없어도, 업무 고정 프리셋에 검수자 값이 없어도 경고와 함께 통과한다', () => {
  const cases = [
    ['작업자, 프리셋 값과 다름', {start: asStart()}],
    ['검수자, 프리셋 값과 다름', {start: reviewerAs(), phaseProfile: 'reviewer'}],
    ['프리셋에 그 역할 값 없음', {start: reviewerAs(), settings: (() => { const v = asSettings(); delete v.presets.B.roles.reviewer; return v; })()}],
    ['업무 고정 프리셋 P에 검수자 값 없음', {start: reviewerAs(), workPreset: 'P', hasWork: true}],
    ['업무 고정 프리셋 Q의 검수자 값과 다름', {start: reviewerAs(), workPreset: 'Q', hasWork: true}],
    ['프리셋 출처 칸을 이은 검수자(단독 카드)', {start: reviewerAs({presetSource: 'review-for', settingsPreset: 'P'})}],
    ['비교 프리셋만 적힌 검수자', {start: reviewerAs({settingsPreset: 'Q'})}],
  ];
  for (const [name, input] of cases) {
    const verdict = guard(input);
    assert.deepEqual([verdict.result, verdict.code], ['warn', 'as-choice'], `${name}: ${JSON.stringify(verdict)}`);
    assert.deepEqual(verdict.ledger, {result: 'warn', code: 'as-choice', settingsRevision: 9}, name);
    assert.match(verdict.warning, /^경고: .*직접 지정\(--as\)/, name);
  }
});

test('A11 발령 검사: --as 세션은 재검사나 신원 대조가 하나라도 안 맞으면 거절하고, --allow-old-runner 이유만 예외다', () => {
  const blocked = asSettings(); blocked.blocked.push({model: 'claude-t-fable', reason: '띄운 뒤 막음'});
  const removed = asSettings(); removed.runners.claude.models = removed.runners.claude.models.filter(m => m.model !== 'claude-t-fable');
  const effort = asSettings(); effort.runners.claude.models.find(m => m.model === 'claude-t-fable').efforts = ['low'];
  const cases = [
    ['띄운 뒤 막은 모델', {start: asStart(), settings: blocked}, /정책으로 막은 모델/],
    ['목록에서 빠진 모델', {start: asStart(), settings: removed}, /고를 수 없는 모델/],
    ['지원하지 않게 된 강도', {start: asStart(), settings: effort}, /지원하지 않는 강도/],
    ['시작 명령의 모델이 runnerChoice와 다름', {start: asStart({cmd: CMD.workerB})}, /시작 명령.*claude · claude-t-sonnet/],
    ['시작 명령의 실행기가 runnerChoice와 다름', {start: asStart({cmd: CMD.astra})}, /시작 명령.*codex · gpt-t-astra/],
    ['runnerChoice 칸이 없음', {start: asStart({extra: {runnerChoice: undefined}})}, /직접 지정 값\(runnerChoice\)이 시작 기록에 없다/],
  ];
  for (const [name, input, pattern] of cases) {
    const verdict = guard(input);
    assert.deepEqual([verdict.result, verdict.code], ['reject', 'as-choice-invalid'], `${name}: ${JSON.stringify(verdict)}`);
    const lines = verdict.message.split('\n');
    assert.match(lines[0], /^카드 발령 거절: /, name);
    assert.match(verdict.message, pattern, name);
    assert.ok(lines.some(line => line.startsWith('조치: ')), name);
    const allowed = guard({...input, allowOldRunner: '감독 확인'});
    assert.deepEqual([allowed.result, allowed.code, allowed.ledger.reason], ['allowed', 'as-choice-invalid', '감독 확인'], name);
  }
  // 카드 종류 검사가 먼저다: 작업 카드를 --as 검수자 세션에 보내면 지금처럼 종류 어긋남으로 거절한다.
  const mismatch = guard({start: reviewerAs(), phaseProfile: 'worker'});
  assert.deepEqual([mismatch.result, mismatch.code], ['reject', 'profile-phase-mismatch']);
  // 설정 파일을 못 읽으면 지금처럼 거절한다.
  const home = asHome(null);
  fs.writeFileSync(path.join(home, 'runner-settings.json'), '{깨진 파일');
  const unreadable = guard({start: asStart(), home});
  assert.deepEqual([unreadable.result, unreadable.code], ['reject', 'settings-unreadable']);
});

test('A11 --as가 아닌 세션의 발령은 지금과 같다: --cmd로 뜬 다른 모델 세션은 거절, 설정값 세션은 통과, 대체 후보 세션은 경고', () => {
  const byCmd = {kind: 'start', floor: 'tmux', role: 'w', session: 'kadan-w', panePid: '111', cmd: CMD.fable, roleProfile: 'worker',
    launchSource: 'override', overrideReason: '시험', settingsRevision: 9, settingsCmd: CMD.workerB};
  const rejected = guard({start: byCmd});
  assert.deepEqual([rejected.result, rejected.code], ['reject', 'runner-or-model']);
  assert.match(rejected.message, /옛 실행기·모델 세션이다/);
  assert.deepEqual(guard({start: {...byCmd, cmd: CMD.workerB, launchSource: 'settings', settingsPreset: 'B'}}), {result: 'pass'});
  const fallback = guard({start: {...byCmd, role: 'rv', session: 'kadan-rv', roleProfile: 'reviewer', cmd: CMD.agy, launchSource: 'fallback', fallbackIndex: 1}});
  assert.deepEqual([fallback.result, fallback.code], ['warn', 'fallback']);
  // 프리셋에 역할 값이 없으면 --cmd 세션은 지금처럼 검사 없이 건너뛴다.
  const noValue = asSettings(); delete noValue.presets.B.roles.worker;
  assert.deepEqual(guard({start: byCmd, settings: noValue}), {result: 'skip', reason: 'no-role-value'});
});

// 실제 발령 경로(guardedSend)로 카드를 보낸다. 바닥만 가짜다.
// workPreset을 주면 그 프리셋에 고정된 업무를 만들어 카드를 묶고, 발령이 업무에서 프리셋을 읽는 실제 길로 보낸다.
function dispatchRig(start, {difficulty, settings = asSettings(), workPreset = null} = {}) {
  const home = asHome(settings);
  appendLedger(start, home);
  const store = new CardStore(home);
  const card = store.create({repo: 'test', id: 'card-1', repoPath: home, body: '# 시험', ...(difficulty ? {difficulty} : {})});
  store.update(card.key, {status: 'assigned', role: start.role, board: 'test', scope: '시험', rallyId: 'test', rallyTitle: '묶음', rallyRound: '1',
    rallyStep: start.roleProfile === 'reviewer' ? 'review' : 'implementation'}, {revision: 1, note: '시험 배정'});
  let workKey = null;
  if (workPreset) {
    const works = new WorkStore(home);
    const work = works.create({key: 'test/work', title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: 'lead', repoPath: home, board: 'test', preset: workPreset});
    works.change(work.key, 'link', {execution: card.key, phase: start.roleProfile === 'reviewer' ? 'review' : 'implementation', round: 1},
      {revision: work.revision, by: 'lead', note: '연결'});
    workKey = work.key;
  }
  const lines = [], original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    // 가짜 바닥: 보내는 대상 세션만 살아 있다(검수 대상 작업자는 꺼져 있어 시작 때 기록한 계열로 판단된다).
    guardedSend({floor: {name: 'fake', alive: session => session === start.session, pid: () => String(start.panePid), send: () => ({})}, session: start.session, role: start.role,
      message: '시험', taskId: card.id, recordedPid: String(start.panePid), env: {...process.env, KADAN_HOME: home, KADAN_ROLE: 'lead'},
      ...(workKey ? {mailContext: {workKey, executionKey: card.key}} : {}),
      readEntries: () => readLedger(home), record: entry => appendLedger(entry, home), saveBody: () => {}});
  } finally { console.error = original; }
  return {lines, send: readLedger(home).find(entry => entry.kind === 'send')};
}

test('A11·A16 --as 세션 발령 기록: runnerGuard는 warn·as-choice, runnerChoice에 강도까지, launchSource는 override', () => {
  const {lines, send} = dispatchRig(asStart());
  assert.deepEqual(send.runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9});
  assert.deepEqual(send.runnerChoice, {runner: 'claude', model: 'claude-t-fable', effort: 'high'});
  assert.equal(send.launchSource, 'override');
  assert.ok(lines.some(line => /직접 지정\(--as\)/.test(line)), lines.join('\n'));
  // 검수자: reviewFor도 발령 기록으로 옮겨진다.
  const reviewFor = REVIEW_FOR;
  const review = dispatchRig(reviewerAs({reviewFor}));
  assert.deepEqual(review.send.runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9});
  assert.deepEqual(review.send.reviewFor, reviewFor);
});

test('A11·A17 업무가 고정한 프리셋에 검수자 값이 없어도(P)·달라도(Q) --as 검수자의 실제 발령 기록은 warn·as-choice다', () => {
  for (const workPreset of ['P', 'Q']) {
    const {send} = dispatchRig(reviewerAs({presetSource: 'review-for', settingsPreset: workPreset, presetWorkKey: 'test/work'}), {workPreset});
    assert.equal(send.workKey, 'test/work', workPreset);
    assert.deepEqual(send.runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9}, workPreset);
    assert.deepEqual([send.launchSource, send.settingsPreset], ['override', workPreset]);
    assert.equal('allowOldRunner' in send, false);
  }
  // 대조: 같은 업무(P)에 설정값으로 뜬 검수자(프리셋 B의 값)를 보내면 지금처럼 거절된다 — P에는 검수자 값이 없다.
  const plain = {kind: 'start', floor: 'tmux', role: 'rv', session: 'kadan-rv', panePid: '111', cmd: CMD.reviewerB, roleProfile: 'reviewer',
    launchSource: 'settings', settingsPreset: 'B', settingsRevision: 9};
  assert.throws(() => dispatchRig(plain, {workPreset: 'P'}), /프리셋 P의 reviewer 역할 값 없음/);
});

// 운영의 codex는 모델 목록을 설정 파일이 아니라 codex 모델 목록 파일에서 읽는다(catalog). --as 기동과 발령 재검사가 그 파일을 읽는다.
test('A2·A11 모델 목록 파일을 쓰는 실행기(catalog): 목록에 있는 모델만 --as로 띄우고, 발령 재검사도 그 파일로 한다(못 읽으면 거절)', async () => {
  const {launchAs} = await startAs();
  const cache = path.join(asHome(null), 'models_cache.json');
  const writeCache = slugs => fs.writeFileSync(cache, JSON.stringify({models: slugs.map(slug => ({slug, supported_reasoning_levels: [{effort: 'low'}, {effort: 'high'}]}))}));
  const value = asSettings();
  value.runners.codex = {...value.runners.codex, catalog: 'codex-models-cache'};
  delete value.runners.codex.models;
  const before = process.env.KADAN_CODEX_MODELS_CACHE;
  process.env.KADAN_CODEX_MODELS_CACHE = cache;
  try {
    writeCache(['gpt-cat-a']);
    const settings = readSettings(asHome(value));
    const picked = launchAs(settings, 'worker', c('codex', 'gpt-cat-a', 'high'));
    assert.match(picked.cmd, /^codex -p lite --model gpt-cat-a /);
    assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-t-sol', 'high')), /codex에서 고를 수 없는 모델: gpt-t-sol/);
    assert.throws(() => launchAs(settings, 'worker', c('codex', 'gpt-cat-a', 'medium')), /지원하지 않는 강도: medium — 가능: low\/high/);
    const start = asStart({choice: c('codex', 'gpt-cat-a', 'high'), cmd: picked.cmd});
    assert.deepEqual([guard({start, settings: value}).result, guard({start, settings: value}).code], ['warn', 'as-choice']);
    // 띄운 뒤 목록 파일에서 모델이 빠지면 거절, 파일을 못 읽어도 거절한다(다시 검사할 수 없다).
    writeCache(['gpt-cat-b']);
    assert.deepEqual([guard({start, settings: value}).result, guard({start, settings: value}).code], ['reject', 'as-choice-invalid']);
    fs.writeFileSync(cache, '{깨진 파일');
    const unreadable = guard({start, settings: value});
    assert.deepEqual([unreadable.result, unreadable.code], ['reject', 'as-choice-invalid']);
  } finally {
    if (before === undefined) delete process.env.KADAN_CODEX_MODELS_CACHE; else process.env.KADAN_CODEX_MODELS_CACHE = before;
  }
});

test('A12 어려움 카드를 --as 작업자에게 보내면 막지 않고 지금처럼 difficultyMismatch 경고·기록을 남긴다', () => {
  const settings = asSettings(); settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-opus', 'high');
  const {lines, send} = dispatchRig(asStart(), {difficulty: 'hard', settings});
  assert.equal(send.difficulty, 'hard');
  assert.equal(send.difficultyMismatch, true);
  assert.equal(send.runnerGuard.code, 'as-choice');
  assert.ok(lines.some(line => /어려움 카드\(card-1\)를 어려운 일 작업자가 아닌 kadan-w에 보낸다/.test(line)), lines.join('\n'));
});

test('A12 지금과 같다: 설정값으로 뜬 보통 작업자에게 어려움 카드를 보내도 같은 경고·기록이다', () => {
  const settings = asSettings(); settings.presets.B.roles['worker-hard'] = c('claude', 'claude-t-opus', 'high');
  const plain = {kind: 'start', floor: 'tmux', role: 'w', session: 'kadan-w', panePid: '111', cmd: CMD.workerB, roleProfile: 'worker',
    launchSource: 'settings', settingsPreset: 'B', settingsRevision: 9, runnerChoice: c('claude', 'claude-t-sonnet', 'high')};
  const {send} = dispatchRig(plain, {difficulty: 'hard', settings});
  assert.equal(send.difficultyMismatch, true);
  assert.equal('runnerGuard' in send, false);
});

test('A13 이어 적기 도우미: 모델을 바꾸지 않은 다시 띄우기만 --as 칸을 잇고, 명령의 실행기·모델이 달라졌으면 잇지 않는다', async () => {
  const {asCarryCells} = await startAs();
  const reviewFor = {role: 'wk', model: 'gpt-t-astra', family: 'gpt'};
  const start = reviewerAs({overrideReason: '둘째 검수자', settingsCmd: CMD.reviewerB, reviewFor, presetSource: 'review-for', settingsPreset: 'P', presetWorkKey: 'repo/w1'});
  assert.deepEqual(asCarryCells(start, `${CMD.fable} --resume 0197aaaa-1111-4222-8333-444455556666`), {
    launchSource: 'override', overrideKind: 'as', runnerChoice: c('claude', 'claude-t-fable', 'high'), settingsRevision: 9,
    settingsCmd: CMD.reviewerB, overrideReason: '둘째 검수자', reviewFor, presetSource: 'review-for', settingsPreset: 'P', presetWorkKey: 'repo/w1'});
  // 비교 작업자에 붙인 검수자: settingsPreset만 있어도 잇는다.
  assert.deepEqual(asCarryCells(reviewerAs({settingsPreset: 'Q'}), CMD.fable),
    {launchSource: 'override', overrideKind: 'as', runnerChoice: c('claude', 'claude-t-fable', 'high'), settingsRevision: 9, reviewFor: REVIEW_FOR,
      settingsPreset: 'Q'});
  // 모델·실행기가 바뀐 다시 띄우기(한도 교대 등)는 --as 표시를 잇지 않는다 — 이으면 발령 검사의 신원 대조가 그 세션을 거절한다.
  assert.deepEqual(asCarryCells(start, CMD.workerB), {});
  assert.deepEqual(asCarryCells(start, CMD.astra), {});
  // --as가 아니고 작업자·검수자 프로필도 아니거나, 실제 조합(runnerChoice)이 기록되지 않은 세션에는 아무것도 더하지 않는다.
  assert.deepEqual(asCarryCells({kind: 'start', cmd: CMD.fable, launchSource: 'override', overrideReason: 'x', runnerChoice: c('claude', 'claude-t-fable', 'high')}, CMD.fable), {});
  assert.deepEqual(asCarryCells({kind: 'start', cmd: CMD.workerB, launchSource: 'settings'}, CMD.workerB), {});
});

test('KDN-TODO-240-(5) 이어 적기 도우미: 설정값·대체 후보로 뜬 작업자·검수자는 같은 모델로 다시 뜰 때 비교 군 정보만 잇는다', async () => {
  const {asCarryCells} = await startAs();
  const choice = c('claude', 'claude-t-sonnet', 'high'), resumed = `${CMD.workerB} --resume 0197aaaa-1111-4222-8333-444455556666`;
  const base = {kind: 'start', cmd: CMD.workerB, roleProfile: 'worker', launchSource: 'settings', settingsRevision: 9, settingsPreset: 'B', runnerChoice: choice};
  const kept = {launchSource: 'settings', runnerChoice: choice, settingsRevision: 9, settingsPreset: 'B'};
  assert.deepEqual(asCarryCells(base, resumed), kept);
  // 비교 모드 예약·대체 후보 번호·직접 명령의 이유 등 다른 칸은 잇지 않는다: 발령 검사와 한도 안내가 그 칸으로 다르게 움직인다.
  assert.deepEqual(asCarryCells({...base, launchSource: 'fallback', fallbackIndex: 1, fallbackReason: 'x', compareMode: true, pickId: 'p', settingsCmd: 'y',
    overrideReason: 'z'}, resumed), {...kept, launchSource: 'fallback'});
  assert.deepEqual(asCarryCells({...base, roleProfile: 'reviewer', launchSource: 'review-for', reviewFor: REVIEW_FOR}, resumed),
    {...kept, launchSource: 'review-for', reviewFor: REVIEW_FOR});
  // 모델이 바뀐 다시 띄우기, 비서(복원이 설정값을 새로 적는다)·감독, 조합 기록이 없는 옛 세션은 잇지 않는다.
  assert.deepEqual(asCarryCells(base, CMD.fable), {});
  for (const roleProfile of ['secretary', 'conductor', undefined]) assert.deepEqual(asCarryCells({...base, roleProfile}, resumed), {});
  assert.deepEqual(asCarryCells({...base, runnerChoice: undefined}, resumed), {});
});

const previewFloor = {name: 'fake', alive: () => true, pid: session => (session === 'kadan-w' ? '111' : '222')};
const plainWorker = {kind: 'start', floor: 'tmux', role: 'p', session: 'kadan-p', panePid: '222', cmd: CMD.workerB, roleProfile: 'worker', launchSource: 'settings', settingsPreset: 'B'};

test('A14 지금과 같다: --as 세션이 없으면 살아 있는 세션 미리 보기의 결과 꼴이 그대로다', () => {
  const without = relaunchPreview({home: asHome(), floor: previewFloor, readEntries: () => [plainWorker]});
  assert.deepEqual(without, {settingsRevision: 9, checked: 1, ok: 1, relaunch: [], fallbackOk: []});
});

test('A14 살아 있는 세션 미리 보기: --as 세션을 따로 표시한다', () => {
  const home = asHome(), floor = previewFloor, plain = plainWorker;
  const preview = relaunchPreview({home, floor, readEntries: () => [plain, asStart()]});
  assert.deepEqual([preview.checked, preview.ok, preview.relaunch.length], [2, 1, 0]);
  assert.deepEqual(preview.asChoice, [{role: 'w', session: 'kadan-w', profile: 'worker', work: null, preset: 'B', have: 'claude · claude-t-fable'}]);
  const text = relaunchLines(preview).join('\n');
  assert.match(text, /직접 지정\(--as\) 세션 1개/);
  assert.match(text, /w\(worker · claude · claude-t-fable\)/);
  assert.match(text, /--model-from-settings.*직접 지정이 풀린다/);
});

// kadan super --as의 거절·기동은 실물 CLI 시험(tests/start-as-cli.test.mjs)이 본다: 지금 코드는 옵션이 있으면 프로세스를 끝낸다.
test('A15 지금과 같다: 옵션 없는 kadan super는 start에 프로필만 넘긴다', () => {
  const calls = [];
  const deps = {start: (argv, flags) => calls.push(['start', argv, flags]), attach: argv => calls.push(['attach', argv]), alive: () => false,
    livePid: () => null, cwd: '/w/sample-repo', home: '/nonexistent-kadan-home', entries: [], rootOf: dir => dir};
  cmdSuper([], {}, deps);
  assert.deepEqual(calls, [['start', ['sample-repo-슈퍼감독'], {profile: 'super'}]]);
});

test('A16 지금과 같다: --cmd 세션과 설정값 세션의 출처 분류는 그대로다', () => {
  assert.deepEqual(launchOrigin({launchSource: 'override', overrideReason: '시험', settingsCmd: 'x'}), {source: 'override'});
  assert.deepEqual(launchOrigin({launchSource: 'settings'}), {source: 'settings'});
  assert.deepEqual(launchOrigin({launchSource: 'settings', restartOf: 'abc'}), {source: 'resume'});
});

test('A16 세션 출처 분류: --as 세션에는 as:true가 더해진다', () => {
  assert.deepEqual(launchOrigin(asStart()), {source: 'override', as: true});
  // 다시 띄운 --as 세션은 지금처럼 "다시 띄움"이고 as 표시가 남는다.
  assert.deepEqual(launchOrigin(asStart({extra: {restartOf: 'abc'}})), {source: 'resume', as: true});
});

test('A16 runners report: --as 세션의 발령은 조합(강도 포함)으로 귀속되고 "명시 명령"으로 집계된다', () => {
  const stamp = minutes => new Date(Date.parse('2026-12-01T00:00:00.000Z') + minutes * 60000).toISOString();
  const worker = c('claude', 'claude-t-fable', 'high'), reviewer = c('omo', 'omo-t-a', 'low');
  const entries = [
    {kind: 'send', taskId: 'impl-1', executionKey: 'test/impl-1', workKey: 'test/work', role: 'w', compareMode: false, settingsPreset: null, pickId: null,
      launchSource: 'override', runnerChoice: worker, runnerGuard: {result: 'warn', code: 'as-choice'}, t: stamp(1)},
    {kind: 'done', taskId: 'impl-1', executionKey: 'test/impl-1', role: 'w', result: 'ok', t: stamp(11)},
    {kind: 'send', taskId: 'review-1', executionKey: 'test/review-1', workKey: 'test/work', role: 'rv', reviewFor: {role: 'w'}, compareMode: false,
      settingsPreset: 'P', pickId: null, launchSource: 'override', runnerChoice: reviewer, t: stamp(12)},
    {kind: 'done', taskId: 'review-1', executionKey: 'test/review-1', role: 'rv', result: 'ok', t: stamp(20)},
  ];
  const works = [{key: 'test/work', status: 'open', executions: [{key: 'test/impl-1', phase: 'implementation', round: 1}, {key: 'test/review-1', phase: 'review', round: 1}]}];
  const report = calculateCompareReport({entries, works, cards: [{key: 'test/review-1', result: {outcome: 'pass'}}]}, {asOf: stamp(30)});
  const rows = report.groups.flatMap(group => group.rows);
  assert.equal(rows.length, 1, JSON.stringify(report));
  assert.equal(JSON.stringify(report).includes('명시 명령'), true);
  assert.equal(JSON.stringify(rows[0]).includes('claude-t-fable'), true);
  assert.equal(JSON.stringify(report.groups[0]).includes('omo-t-a'), true);
  assert.equal(report.unknown.count, 0);
});

// ── PR A 1라운드 수정(기대값 표 B1~B6)
test('B1 --as 검수자 발령: 검수 대상 작업자의 지금 계열이 검수자와 같거나 모르면 거절하고, 다르면 지금처럼 as-choice 경고로 통과한다', () => {
  const now = model => () => ({alive: true, model});
  const check = (input, expected, pattern) => {
    const verdict = guard({phaseProfile: 'reviewer', ...input});
    assert.deepEqual([verdict.result, verdict.code], expected, JSON.stringify(verdict));
    if (pattern) assert.match(verdict.message, pattern);
    return verdict;
  };
  // 살아 있는 작업자: 지금 세대의 실제 명령에서 읽은 모델로 본다(시작 때 기록한 계열이 아니다).
  check({start: reviewerAs(), reviewWorker: now('gpt-t-astra')}, ['warn', 'as-choice']);
  const same = check({start: reviewerAs(), reviewWorker: now('claude-t-sonnet')}, ['reject', 'as-review-family'], /작업자 wk.*claude-t-sonnet\(claude\).*검수자.*claude-t-fable\(claude\).*같은 계열/);
  assert.match(same.message.split('\n')[0], /^카드 발령 거절: /);
  assert.ok(same.message.split('\n').some(line => line.startsWith('조치: ')));
  check({start: reviewerAs(), reviewWorker: now('mystery-model')}, ['reject', 'as-review-family'], /작업자 wk.*mystery-model.*계열을 모른다/);
  check({start: reviewerAs(), reviewWorker: () => ({alive: true, model: null})}, ['reject', 'as-review-family'], /작업자 wk.*실행 모델을 읽지 못했다/);
  // 작업자가 살아 있지 않으면 시작 때 기록한 계열로 판단한다.
  check({start: reviewerAs(), reviewWorker: () => ({alive: false})}, ['warn', 'as-choice']);
  check({start: reviewerAs({reviewFor: {...REVIEW_FOR, family: 'claude'}}), reviewWorker: () => ({alive: false})}, ['reject', 'as-review-family'], /같은 계열/);
  check({start: reviewerAs({reviewFor: {...REVIEW_FOR, family: undefined}}), reviewWorker: () => ({alive: false})}, ['reject', 'as-review-family'], /계열을 모른다/);
  // 검수 대상 기록이 없으면 확인할 수 없어 거절한다. 예외는 --allow-old-runner 이유뿐이다.
  check({start: reviewerAs({reviewFor: undefined})}, ['reject', 'as-review-family'], /검수 대상\(reviewFor\)/);
  const allowed = guard({start: reviewerAs(), phaseProfile: 'reviewer', reviewWorker: now('claude-t-sonnet'), allowOldRunner: '감독 확인'});
  assert.deepEqual([allowed.result, allowed.code, allowed.ledger.reason], ['allowed', 'as-review-family', '감독 확인']);
  // 검수자 자신의 계열을 모르게 된 경우(계열 규칙이 지워짐)도 거절한다.
  const noFamily = asSettings(); delete noFamily.families.claude;
  check({start: reviewerAs(), settings: noFamily, reviewWorker: now('gpt-t-astra')}, ['reject', 'as-review-family'], /검수자.*계열을 모른다/);
  // 작업자의 지금 상태를 확인하다 실패하면 기록한 계열로 넘어가지 않고 거절한다.
  check({start: reviewerAs(), reviewWorker: () => { throw new Error('바닥 조회 실패'); }}, ['reject', 'as-review-family'], /지금 상태를 확인하지 못했다\(바닥 조회 실패\)/);
  // 작업자 세션(--as)에는 이 검사가 없다.
  assert.deepEqual([guard({start: asStart(), reviewWorker: now('claude-t-sonnet')}).code], ['as-choice']);
});

test('B1 작업자를 같은 이름으로 교대해 검수자와 같은 계열이 되면, 이미 떠 있던 --as 검수자의 발령이 거절된다(실제 발령 경로)', () => {
  const home = asHome();
  const pids = {'kadan-wk': '50', 'kadan-rv': '111'};
  const floor = {name: 'fake', alive: session => session in pids, pid: session => pids[session], send: () => ({})};
  const store = new CardStore(home);
  const cardFor = id => {
    const card = store.create({repo: 'test', id, repoPath: home, body: '# 검수'});
    store.update(card.key, {status: 'assigned', role: 'rv', board: 'test', scope: '시험', rallyId: 'test', rallyTitle: '묶음', rallyRound: '1', rallyStep: 'review'},
      {revision: 1, note: '시험 배정'});
    return card;
  };
  const send = (card, extra = {}) => guardedSend({floor, session: 'kadan-rv', role: 'rv', message: '검수', taskId: card.id, recordedPid: '111',
    env: {...process.env, KADAN_HOME: home, KADAN_ROLE: 'lead'}, readEntries: () => readLedger(home), record: entry => appendLedger(entry, home),
    saveBody: () => {}, ...extra});
  const quiet = fn => { const original = console.error; console.error = () => {}; try { return fn(); } finally { console.error = original; } };
  const sends = () => readLedger(home).filter(entry => entry.kind === 'send');
  appendLedger({kind: 'start', floor: 'tmux', role: 'wk', session: 'kadan-wk', panePid: '50', cmd: CMD.astra, roleProfile: 'worker', launchSource: 'settings'}, home);
  appendLedger(reviewerAs(), home);
  // 처음: 작업자 gpt, 검수자 claude → 통과.
  quiet(() => send(cardFor('review-1')));
  assert.deepEqual(sends().at(-1).runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9});
  // 작업자가 한도로 멈춰 같은 이름으로 claude 대체 후보로 다시 떴다(새 세대).
  appendLedger({kind: 'stop', role: 'wk', session: 'kadan-wk'}, home);
  pids['kadan-wk'] = '60';
  appendLedger({kind: 'start', floor: 'tmux', role: 'wk', session: 'kadan-wk', panePid: '60', cmd: CMD.workerB, roleProfile: 'worker',
    launchSource: 'fallback', fallbackIndex: 1}, home);
  const second = cardFor('review-2');
  assert.throws(() => quiet(() => send(second)), error => error.code === 'KADAN_STALE_RUNNER' && /작업자 wk.*claude-t-sonnet\(claude\).*같은 계열/.test(error.message));
  assert.equal(sends().length, 1);
  // 의도한 예외는 이유와 함께만.
  quiet(() => send(second, {allowOldRunner: '감독이 확인함'}));
  assert.deepEqual([sends().at(-1).runnerGuard.result, sends().at(-1).runnerGuard.code], ['allowed', 'as-review-family']);
  // 작업자가 꺼져 있으면 시작 때 기록한 계열(gpt)로 판단해 통과한다.
  delete pids['kadan-wk'];
  quiet(() => send(cardFor('review-3')));
  assert.deepEqual(sends().at(-1).runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9});
});

test('B2 다시 띄우기 전 재검사 도우미: --as 세션의 모델이 막혔거나 목록에서 빠졌으면 던지고 설정값으로 다시 띄우라고 안내한다', async () => {
  const {assertAsRelaunchAllowed} = await startAs();
  const blocked = asSettings(); blocked.blocked.push({model: 'claude-t-fable', reason: '띄운 뒤 막음'});
  const removed = asSettings(); removed.runners.claude.models = removed.runners.claude.models.filter(m => m.model !== 'claude-t-fable');
  const read = value => readSettings(asHome(value));
  assert.doesNotThrow(() => assertAsRelaunchAllowed(read(asSettings()), asStart(), '안내'));
  assert.throws(() => assertAsRelaunchAllowed(read(blocked), asStart(), 'kadan restart w --model-from-settings로 설정값으로 다시 띄우세요'),
    /직접 지정\(--as\) 값\(claude · claude-t-fable · high\).*정책으로 막은 모델: claude-t-fable.*--model-from-settings로 설정값으로 다시 띄우세요/);
  assert.throws(() => assertAsRelaunchAllowed(read(removed), asStart(), '안내'), /고를 수 없는 모델: claude-t-fable/);
  assert.throws(() => assertAsRelaunchAllowed(read(asSettings()), asStart({extra: {runnerChoice: undefined}}), '안내'), /runnerChoice/);
  assert.throws(() => assertAsRelaunchAllowed(null, asStart(), '안내'), /실행 모델 설정/);
  // --as가 아닌 세션은 검사하지 않는다(지금 그대로).
  assert.doesNotThrow(() => assertAsRelaunchAllowed(read(blocked), {kind: 'start', cmd: CMD.fable, roleProfile: 'worker', launchSource: 'override'}, '안내'));
});

test('KDN-TODO-098: 프로필 이름이 상속 속성(constructor 등)이면 역할로 읽지 않고 거절한다', async () => {
  const {assertAsRelaunchAllowed, launchAs} = await startAs();
  const settings = settingsOf();
  for (const roleProfile of ['constructor', 'toString', '__proto__']) {
    assert.throws(() => launchAs(settings, roleProfile, c('claude', 'claude-t-fable', 'high')), /--profile worker\|reviewer\|conductor\|super/, roleProfile);
    assert.throws(() => assertAsRelaunchAllowed(settings, asStart({extra: {roleProfile}}), '안내'),
      /시작 기록의 프로필\(.*\)로는 검사할 수 없다/, roleProfile);
  }
});

test('B3 --as의 빈 칸은 모두 문법 오류다: 끝의 빈 강도 칸(모델:), 빈 실행기, 빈 모델', async () => {
  const {parseAsSpec} = await startAs();
  for (const bad of ['agy:gem-t-high:', 'codex:gpt-t-sol:', ':gem-t-high', ':gpt-t-sol:high', 'codex::high', 'agy::', 'codex: :high', 'agy:gem-t-high: '])
    assert.throws(() => parseAsSpec(bad), /--as에는 실행기:모델\[:강도\] 하나만/, bad);
  assert.deepEqual(parseAsSpec('agy:gem-t-high'), {runner: 'agy', model: 'gem-t-high'});
  assert.deepEqual(parseAsSpec('codex:gpt-t-sol:high'), {runner: 'codex', model: 'gpt-t-sol', effort: 'high'});
});

test('B5 --for --as: 작업자가 고정한 프리셋이 지금 설정에 없으면 기존 --for처럼 거절하고, 프리셋이 있고 검수자 값만 비어 있으면 통과한다', async () => {
  const settings = settingsOf(), choice = c('claude', 'claude-t-fable', 'high');
  await assert.rejects(() => forAs(settings, workerEntry({settingsPreset: 'Gone', presetSource: 'work', presetWorkKey: 'repo/w1'}), choice),
    /^Error: 검수자 시작 거절: 없는 프리셋: Gone$/);
  await assert.rejects(() => forAs(settings, workerEntry({settingsPreset: 'Gone', compareMode: true, pickId: 'pick-1'}), choice), /검수자 시작 거절: 없는 프리셋: Gone/);
  // 기존 --for의 같은 경우 문구.
  const {reviewerLaunch} = await import('../src/reviewer-launch.mjs');
  assert.throws(() => reviewerLaunch({settings, entries: [workerEntry({settingsPreset: 'Gone', presetSource: 'work'})], workerRole: 'wk',
    workerSession: 'kadan-wk', currentPid: '50'}), /검수자 시작 거절: 없는 프리셋: Gone/);
  // P는 있고 검수자 값만 없다 → 통과(쓰는 흐름 3).
  const pinned = await forAs(settings, workerEntry({settingsPreset: 'P', presetSource: 'work', presetWorkKey: 'repo/w1'}), choice);
  assert.deepEqual([pinned.presetSource, pinned.settingsPreset], ['review-for', 'P']);
});

test('B6 쓰지 않는 내보내기 shownChoice는 없다', async () => {
  assert.equal('shownChoice' in await startAs(), false);
});

// ── PR A 2라운드 수정(기대값 표 C1): 새 이름으로 교대한 "업무의 지금 작업자"도 대조한다.
test('C1 --as 검수자 발령: 업무의 지금 작업자가 검수 대상과 다른 역할이면 그 역할의 계열도 대조한다(검사 함수)', () => {
  // 검수자 codex(gpt). 검수 대상으로 기록된 선임 wk는 claude(다른 계열)이고 꺼져 있다.
  const reviewFor = {...REVIEW_FOR, model: 'claude-t-sonnet', family: 'claude', reviewerModel: 'gpt-t-astra', reviewerFamily: 'gpt'};
  const start = asStart({role: 'rv', profile: 'reviewer', choice: c('codex', 'gpt-t-astra', 'high'), cmd: CMD.astra, extra: {reviewFor}});
  const off = () => ({alive: false});
  const verdict = current => guard({start, phaseProfile: 'reviewer', reviewWorker: off, currentWorker: () => current});
  const same = verdict({role: 'wk2', alive: true, model: 'gpt-t-sol'});
  assert.deepEqual([same.result, same.code], ['reject', 'as-review-family'], JSON.stringify(same));
  assert.match(same.message, /지금 작업자 wk2.*gpt-t-sol\(gpt\).*검수자.*gpt-t-astra\(gpt\).*같은 계열/);
  assert.deepEqual([verdict({role: 'wk2', alive: true, model: 'claude-t-fable'}).code], ['as-choice']);
  // 후임이 꺼져 있어도 마지막 시작 기록의 모델로 본다(호출부가 넘긴다). 모델·계열을 모르면 거절.
  assert.deepEqual([verdict({role: 'wk2', alive: false, model: 'gpt-t-sol'}).code], ['as-review-family']);
  assert.match(verdict({role: 'wk2', alive: true, model: null}).message, /지금 작업자 wk2.*실행 모델을 읽지 못했다/);
  assert.match(verdict({role: 'wk2', alive: true, model: 'mystery-model'}).message, /지금 작업자 wk2.*mystery-model.*계열을 모른다/);
  // 지금 작업자가 검수 대상과 같은 역할이거나, 업무에 구현·수정 실행이 없으면(null) 검수 대상만으로 판단한다(지금 동작).
  assert.deepEqual([verdict({role: 'wk', alive: false, model: 'gpt-t-sol'}).code], ['as-choice']);
  assert.deepEqual([verdict(null).code], ['as-choice']);
  // 지금 작업자 조회가 실패하면 거절한다. 예외는 --allow-old-runner 이유뿐이다.
  const failed = guard({start, phaseProfile: 'reviewer', reviewWorker: off, currentWorker: () => { throw new Error('카드 조회 실패'); }});
  assert.deepEqual([failed.result, failed.code], ['reject', 'as-review-family']);
  const allowed = guard({start, phaseProfile: 'reviewer', reviewWorker: off, currentWorker: () => ({role: 'wk2', alive: true, model: 'gpt-t-sol'}), allowOldRunner: '감독 확인'});
  assert.deepEqual([allowed.result, allowed.code], ['allowed', 'as-review-family']);
});

// 업무 W: 구현(선임 wk) → 수정(후임, 새 이름) → 검수(rv). 실제 발령 함수로 검수 카드를 보낸다.
function handoffRig({successor, successorAlive = true, extraFix = null, handover = null, noImpl = false, bareFix = false, unlinkedReview = false, reviewer = null} = {}) {
  const home = asHome();
  const store = new CardStore(home), works = new WorkStore(home);
  const work = works.create({key: 'test/w', title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: 'lead', repoPath: home, board: 'test'});
  const link = (id, role, phase, {status = 'assigned'} = {}) => {
    const card = store.create({repo: 'test', id, repoPath: home, body: '# 카드'});
    store.update(card.key, {status: 'assigned', role, board: 'test', scope: '범위', rallyId: 'w', rallyTitle: '묶음', rallyRound: '1',
      rallyStep: phase}, {revision: 1, note: '배정'});
    if (status !== 'assigned') store.update(card.key, {status}, {revision: 2, note: status});
    works.change(work.key, 'link', {execution: card.key, phase, round: 1}, {revision: works.get(work.key).revision, by: 'lead', note: '연결'});
    return card;
  };
  const pids = {'kadan-rv': '111'};
  const reviewFor = {...REVIEW_FOR, model: 'claude-t-sonnet', family: 'claude', reviewerModel: 'gpt-t-astra', reviewerFamily: 'gpt'};
  // 선임 wk(claude)는 한도로 꺼졌다.
  appendLedger({kind: 'start', floor: 'tmux', role: 'wk', session: 'kadan-wk', panePid: '50', cmd: CMD.workerB, roleProfile: 'worker', launchSource: 'settings'}, home);
  appendLedger(reviewer ? {kind: 'start', floor: 'tmux', role: 'rv', session: 'kadan-rv', panePid: '111', roleProfile: 'reviewer', ...reviewer(reviewFor)}
    : asStart({role: 'rv', profile: 'reviewer', choice: c('codex', 'gpt-t-astra', 'high'), cmd: CMD.astra, extra: {reviewFor}}), home);
  appendLedger({kind: 'stop', role: 'wk', session: 'kadan-wk'}, home);
  const impl = noImpl ? null : link('impl-1', 'wk', 'implementation');
  // 인계: 구현 카드의 담당 칸은 선임 wk 그대로이고, 인계 기록이 그 카드를 후임에게 넘긴다(새 실행 없음).
  if (handover) {
    appendLedger({kind: 'start', floor: 'tmux', role: handover.role, session: `kadan-${handover.role}`, panePid: '70', cmd: handover.cmd,
      roleProfile: 'worker', launchSource: 'fallback', fallbackIndex: 1}, home);
    pids[`kadan-${handover.role}`] = '70';
    appendLedger({kind: 'handover', phase: 'transferred', from: 'wk', to: handover.role, taskIds: [impl.key]}, home);
  }
  if (successor) {
    appendLedger({kind: 'start', floor: 'tmux', role: successor.role, session: `kadan-${successor.role}`, panePid: '60', cmd: successor.cmd,
      roleProfile: 'worker', launchSource: 'fallback', fallbackIndex: 1}, home);
    if (successorAlive) pids[`kadan-${successor.role}`] = '60';
    link('fix-1', successor.role, 'fix');
  }
  if (extraFix) link('fix-2', extraFix.role, 'fix', {status: extraFix.status});
  // 담당 없이 준비만 해 둔 수정 카드(아직 아무에게도 배정하지 않음).
  if (bareFix) {
    const bare = store.create({repo: 'test', id: 'fix-bare', repoPath: home, body: '# 카드'});
    works.change(work.key, 'link', {execution: bare.key, phase: 'fix', round: 2}, {revision: works.get(work.key).revision, by: 'lead', note: '연결'});
  }
  let review;
  if (unlinkedReview) {
    // 어느 업무에도 묶지 않은 검수 카드.
    review = store.create({repo: 'test', id: 'review-1', repoPath: home, body: '# 카드'});
    store.update(review.key, {status: 'assigned', role: 'rv', board: 'test', scope: '범위', rallyId: 'w', rallyTitle: '묶음', rallyRound: '1',
      rallyStep: 'review'}, {revision: 1, note: '배정'});
  } else review = link('review-1', 'rv', 'review');
  const floor = {name: 'fake', alive: session => session in pids, pid: session => pids[session], send: () => ({})};
  const send = (extra = {}) => {
    const original = console.error;
    console.error = () => {};
    try {
      return guardedSend({floor, session: 'kadan-rv', role: 'rv', message: '검수', taskId: review.id, recordedPid: '111',
        mailContext: {workKey: work.key, executionKey: review.key}, env: {...process.env, KADAN_HOME: home, KADAN_ROLE: 'lead'},
        readEntries: () => readLedger(home), record: entry => appendLedger(entry, home), saveBody: () => {}, ...extra});
    } finally { console.error = original; }
  };
  return {home, send, sent: () => readLedger(home).filter(entry => entry.kind === 'send'), store, works, work, impl, review};
}

test('C1 선임(claude) 작업자가 새 이름 후임(codex)으로 교대된 뒤 codex --as 검수자에게 검수 카드를 보내면 거절한다(실제 발령 경로)', () => {
  const r = handoffRig({successor: {role: 'wk2', cmd: CMD.reviewerB}});
  assert.throws(() => r.send(), error => error.code === 'KADAN_STALE_RUNNER' && /지금 작업자 wk2.*gpt-t-sol\(gpt\).*같은 계열/.test(error.message));
  assert.equal(r.sent().length, 0);
  // 업무 주소 없이 카드만 지정해 보내도(카드에서 실행 → 업무를 찾는다) 같은 거절이다.
  assert.throws(() => r.send({mailContext: undefined}), /지금 작업자 wk2.*같은 계열/);
  assert.equal(r.sent().length, 0);
  r.send({allowOldRunner: '감독이 확인함'});
  assert.deepEqual([r.sent()[0].runnerGuard.result, r.sent()[0].runnerGuard.code], ['allowed', 'as-review-family']);
  // 후임이 꺼져 있어도 마지막 시작 기록으로 판단해 거절한다.
  const off = handoffRig({successor: {role: 'wk2', cmd: CMD.reviewerB}, successorAlive: false});
  assert.throws(() => off.send(), /지금 작업자 wk2.*같은 계열/);
});

test('KDN-TODO-097 새 이름 교대: 설정값 --for 검수자도 후임이 같은 계열이면 거절하고 다른 계열이면 그대로 통과한다(실제 발령 경로)', () => {
  const reviewer = reviewFor => ({cmd: CMD.reviewerB, launchSource: 'review-for', settingsPreset: 'B', reviewFor});
  const r = handoffRig({reviewer, successor: {role: 'wk2', cmd: CMD.astra}});
  assert.throws(() => r.send(), error => error.code === 'KADAN_STALE_RUNNER' && /지금 작업자 wk2.*gpt-t-astra\(gpt\).*같은 계열/.test(error.message));
  assert.equal(r.sent().length, 0);
  r.send({allowOldRunner: '감독이 확인함'});
  assert.deepEqual([r.sent()[0].runnerGuard.result, r.sent()[0].runnerGuard.code], ['allowed', 'reviewer-family']);
  for (const input of [{successor: {role: 'wk2', cmd: CMD.fable}}, {}, {noImpl: true}, {unlinkedReview: true}]) {
    const ok = handoffRig({reviewer, ...input});
    ok.send(input.unlinkedReview ? {mailContext: undefined} : {});
    assert.equal('runnerGuard' in ok.sent()[0], false, JSON.stringify(input));
  }
});

test('C1 후임도 검수자와 다른 계열(claude)이면 지금처럼 as-choice 경고로 통과하고, 초안·취소 실행의 담당은 지금 작업자로 보지 않는다', () => {
  const r = handoffRig({successor: {role: 'wk2', cmd: CMD.fable}});
  r.send();
  assert.deepEqual(r.sent()[0].runnerGuard, {result: 'warn', code: 'as-choice', settingsRevision: 9});
  // 가장 최근 수정 실행이 취소된 것이면 그 담당(codex 후임 후보)은 보지 않고 그 앞의 유효한 실행(wk2 claude)을 본다.
  const cancelled = handoffRig({successor: {role: 'wk2', cmd: CMD.fable}, extraFix: {role: 'wk3', status: 'cancelled'}});
  cancelled.send();
  assert.equal(cancelled.sent()[0].runnerGuard.code, 'as-choice');
  // 인계로 담당이 바뀐 경우: 구현 카드의 담당 칸은 선임이어도 인계받은 역할(codex)을 지금 작업자로 본다. 인계받은 쪽이 claude면 통과한다.
  const handed = handoffRig({handover: {role: 'wk9', cmd: CMD.reviewerB}});
  assert.throws(() => handed.send(), /지금 작업자 wk9.*gpt-t-sol\(gpt\).*같은 계열/);
  const handedOk = handoffRig({handover: {role: 'wk9', cmd: CMD.fable}});
  handedOk.send();
  assert.equal(handedOk.sent()[0].runnerGuard.code, 'as-choice');
  // 업무에 선임의 구현 실행만 있으면(교대 없음) 검수 대상 기록만으로 판단한다.
  const plain = handoffRig({});
  plain.send();
  assert.equal(plain.sent()[0].runnerGuard.code, 'as-choice');
});

test('C2 설정값 안내 도우미: 설정값이 멀쩡하면 받은 안내 그대로, 설정값도 막혔거나 없으면 설정을 바꾸라는 문구다', async () => {
  const {settingsFallbackHint, settingsValueProblem} = await startAs();
  const settings = readSettings(asHome(asSettings()));
  assert.equal(settingsFallbackHint(settings, asStart(), '설정값으로 새로 띄우세요'), '설정값으로 새로 띄우세요');
  const blockedValue = asSettings(); blockedValue.blocked.push({model: 'claude-t-sonnet', reason: '정책'});
  assert.match(settingsFallbackHint(readSettings(asHome(blockedValue)), asStart(), 'x'), /^설정값 모델도 막혀 있습니다 — 실행 모델 설정을 바꾸세요\(정책으로 막은 모델: claude-t-sonnet/);
  const noValue = asSettings(); delete noValue.presets.B.roles.worker;
  assert.match(settingsFallbackHint(readSettings(asHome(noValue)), asStart(), 'x'), /설정값도 없습니다/);
  assert.match(settingsFallbackHint(null, asStart(), 'x'), /^실행 모델 설정을 읽을 수 있게 고친 뒤/);
  assert.equal(settingsValueProblem(settings, launchFor(settings, 'worker')), null);
  const unlisted = asSettings(); unlisted.runners.claude.models = [];
  assert.match(settingsValueProblem(readSettings(asHome(unlisted)), launchFor(settings, 'worker')), /claude의 모델 목록에 없다/);
});

// ── PR A 3라운드 수정(기대값 표 D1): 지금 작업자를 "확인하지 못한" 것은 "후임 없음 확인"과 다르다 — 거절한다.
const UNCONFIRMED = /업무의 지금 작업자를 확인하지 못했다/;
// 정상 명령으로는 만들 수 없는 저장소 상태(깨진 업무 기록·이중 연결·사라진 카드)를 시험 홈의 저장소에 직접 만든다.
const rawStore = (home, sql) => { const db = new DatabaseSync(storagePath(home)); try { db.exec(sql); } finally { db.close(); } };
const refusedUnconfirmed = (r, extra, reason) => {
  assert.throws(() => r.send(extra), error => error.code === 'KADAN_STALE_RUNNER' && UNCONFIRMED.test(error.message) && reason.test(error.message),
    `거절 이유: ${reason}`);
  assert.equal(r.sent().length, 0);
  r.send({...extra, allowOldRunner: '감독이 확인함'});
  assert.deepEqual([r.sent()[0].runnerGuard.result, r.sent()[0].runnerGuard.code], ['allowed', 'as-review-family']);
};

test('D1 (가) --as 검수자 발령: 업무 저장소 조회에 실패하면 지금 작업자를 확인하지 못한 것으로 거절한다', () => {
  // 후임 codex가 있지만 업무 기록이 깨져 읽히지 않는다.
  const r = handoffRig({successor: {role: 'wk2', cmd: CMD.reviewerB}});
  rawStore(r.home, `INSERT INTO events(stream,seq,payload) SELECT stream, MAX(seq)+1, '{"key":"test/other","revision":1,"executions":[],"mailRefs":[]}'
    FROM events WHERE stream='works/test/w/events.jsonl'`);
  assert.throws(() => r.works.get(r.work.key), /업무 이력 손상/);
  refusedUnconfirmed(r, {}, /업무.*읽지 못했다.*업무 이력 손상/);
});

test('D1 (나) --as 검수자 발령: 실행이 업무 둘 이상에 묶여 있으면 지금 작업자를 확인하지 못한 것으로 거절한다', () => {
  // 업무 주소 없이 카드만 지정해 보낸다(발령 함수가 실행 → 업무를 찾는다). 정상 연결 명령은 둘째 연결을 거절하므로 기록을 직접 고쳐 만든다.
  const doubleLinked = () => {
    const r = handoffRig({successor: {role: 'wk2', cmd: CMD.fable}});
    const second = r.works.create({key: 'test/w2', title: '업무 2', goal: '목표', scope: '범위', acceptance: '조건', owner: 'lead', repoPath: r.home, board: 'test'});
    const spare = r.store.create({repo: 'test', id: 'spare-1', repoPath: r.home, body: '# 카드'});
    r.works.change(second.key, 'link', {execution: spare.key, phase: 'review', round: 1}, {revision: second.revision, by: 'lead', note: '연결'});
    const stream = `stream='works/test/w2/events.jsonl'`;
    rawStore(r.home, `INSERT INTO events(stream,seq,payload) SELECT stream, seq+1, json_set(replace(payload,'${spare.key}','${r.review.key}'),'$.revision',seq+1)
      FROM events WHERE ${stream} ORDER BY seq DESC LIMIT 1;
      UPDATE heads SET seq=(SELECT MAX(seq) FROM events WHERE ${stream}),
        payload=(SELECT payload FROM events WHERE ${stream} ORDER BY seq DESC LIMIT 1) WHERE ${stream}`);
    assert.equal(r.works.listLatest().filter(work => work.executions.some(link => link.key === r.review.key)).length, 2);
    return r;
  };
  refusedUnconfirmed(doubleLinked(), {mailContext: undefined}, /업무 2개에 묶여/);
  // 업무 주소를 함께 받아 온 발령(--work·--execution, work execute)도 같다: 주소로 받은 업무 하나만 보고 통과시키지 않는다.
  refusedUnconfirmed(doubleLinked(), {}, /업무 2개에 묶여.*test\/w.*test\/w2/);
});

test('D1 (다) --as 검수자 발령: 업무에 묶인 구현·수정 실행의 카드를 읽지 못하면 지금 작업자를 확인하지 못한 것으로 거절한다', () => {
  // 가장 최근 수정 실행(fix-1)의 카드가 카드 목록에서 사라졌다. 그 앞 실행이나 검수 대상 기록으로 돌아가지 않는다.
  const r = handoffRig({successor: {role: 'wk2', cmd: CMD.fable}});
  rawStore(r.home, `DELETE FROM heads WHERE stream='cards/test/fix-1/events.jsonl'`);
  assert.equal(r.store.listSummaries().some(card => card.key === 'test/fix-1'), false);
  refusedUnconfirmed(r, {}, /test\/fix-1.*카드를 읽지 못했다/);
});

test('D1 (라) 후임이 없음을 확인한 경우는 지금처럼 판단한다: 업무 연결 없음·구현·수정 실행 없음·담당 없이 준비만 된 카드', () => {
  const passes = r => { r.send(r.unlinked ? {mailContext: undefined} : {}); assert.equal(r.sent()[0].runnerGuard.code, 'as-choice'); };
  // 어느 업무에도 묶이지 않은 검수 카드: 검수 대상 기록만으로.
  passes({...handoffRig({unlinkedReview: true}), unlinked: true});
  // 업무에 구현·수정 실행이 하나도 없다: 검수 대상 기록만으로.
  passes(handoffRig({noImpl: true}));
  // 담당 없이 준비만 된 수정 카드는 건너뛰고 직전 유효 담당(후임 wk2)으로 판단한다: claude면 통과, codex면 거절.
  passes(handoffRig({successor: {role: 'wk2', cmd: CMD.fable}, bareFix: true}));
  const refused = handoffRig({successor: {role: 'wk2', cmd: CMD.reviewerB}, bareFix: true});
  assert.throws(() => refused.send(), /지금 작업자 wk2.*같은 계열/);
});

// ── PR A 3라운드 수정(기대값 표 D3): 프로필이 비거나 모르는 값인 시작 기록의 안내에 무관한 자리 이름(worker-hard)을 쓰지 않는다.
test('D3 설정값 안내 도우미: 프로필이 비거나 모르는 값이면 문구에 worker-hard 대신 "역할" 또는 그 프로필 값을 쓴다', async () => {
  const {settingsFallbackHint} = await startAs();
  const settings = readSettings(asHome(asSettings()));
  const choice = {runner: 'claude', model: 'claude-t-fable'};
  const empty = settingsFallbackHint(settings, {overrideKind: 'as', runnerChoice: choice}, '정상 안내');
  assert.match(empty, /실행 모델 설정에서 역할 값을 정한 뒤/);
  assert.doesNotMatch(empty, /worker-hard/);
  const unknown = settingsFallbackHint(settings, {overrideKind: 'as', runnerChoice: choice, roleProfile: 'mystery'}, '정상 안내');
  assert.match(unknown, /실행 모델 설정에서 mystery 값을 정한 뒤/);
  assert.doesNotMatch(unknown, /worker-hard/);
});

// ── PR A 4라운드 수정(기대값 표 E2): 프로필 대응표는 자기 속성만 본다. 상속 속성 이름이 프로필로 와도 함수·객체 글자가 안내에 나오지 않는다.
test('E2 설정값 안내 도우미: 프로필이 constructor·toString·__proto__여도 입력값으로 안내하고 함수·객체 글자를 내지 않는다', async () => {
  const {settingsFallbackHint} = await startAs();
  const settings = readSettings(asHome(asSettings()));
  for (const roleProfile of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const hint = settingsFallbackHint(settings, {overrideKind: 'as', runnerChoice: {runner: 'claude', model: 'claude-t-fable'}, roleProfile}, '정상 안내');
    assert.equal(hint, `그 역할의 설정값도 없습니다 — 실행 모델 설정에서 ${roleProfile} 값을 정한 뒤 새로 띄우세요`);
    assert.doesNotMatch(hint, /function|\[object|native code/);
  }
  // 글자가 아닌 프로필 값은 "역할"로.
  assert.match(settingsFallbackHint(settings, {overrideKind: 'as', roleProfile: {}}, '정상 안내'), /실행 모델 설정에서 역할 값을 정한 뒤/);
  // 아는 프로필은 지금처럼: 설정값이 멀쩡하면 받은 안내 그대로.
  assert.equal(settingsFallbackHint(settings, asStart(), '정상 안내'), '정상 안내');
});

// ── PR A 4라운드 수정(기대값 표 E1): 복원 start의 모델 막힘 거절을 알리는 기계가 읽는 한 줄. 쓰는 쪽(start)과 읽는 쪽(복원 실행부)이 같은 함수를 쓴다.
test('E1 거절 사유 줄: 한 줄로 쓰고 그 줄만 읽는다(줄바꿈이 든 이유도 한 줄, 깨진 줄·모르는 코드는 무시)', async () => {
  const {asRestoreRefusalLine, readAsRestoreRefusal, AS_MODEL_BLOCKED} = await startAs();
  assert.equal(AS_MODEL_BLOCKED, 'as-model-blocked');
  const line = asRestoreRefusalLine('이유 첫 줄\n둘째 줄');
  assert.equal(line, 'KADAN_RESTORE_REFUSAL {"code":"as-model-blocked","reason":"이유 첫 줄\\n둘째 줄"}');
  assert.deepEqual(readAsRestoreRefusal(`앞줄\n${line}\n오류: 이유\n`), {code: 'as-model-blocked', reason: '이유 첫 줄\n둘째 줄'});
  for (const text of [undefined, '', '오류: 별도 실패', 'KADAN_RESTORE_REFUSAL {깨짐', `앞 글자 ${line}`, 'KADAN_RESTORE_REFUSAL {"code":"other","reason":"x"}',
    'KADAN_RESTORE_REFUSAL {"code":"as-model-blocked"}'])
    assert.equal(readAsRestoreRefusal(text), null, String(text));
});
