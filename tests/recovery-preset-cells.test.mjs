// 로티 탭 복원이 프리셋 출처 세 칸(presetSource·settingsPreset·presetWorkKey)과 추가 검수자 칸(extraReviewerIndex·reviewFor)을 잇는지 본다.
// restart·reopen은 이미 잇는다. 빠지면 복원한 세션이 활성 프리셋 값과 대조돼 카드 발령이 "옛 세션"으로 거절된다(2026-12-26 F17).
// 원장·설정·발령 검사는 진짜(격리 홈)이고 바닥과 로티 응답만 가짜다. 모델 이름은 모두 가짜다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {inspectRecovery, restoreRecovery} from '../src/recovery.mjs';
import {DEFAULT_FAMILIES, fillLaunchCommand, readSettings} from '../src/runner-settings.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';

const ID = '22222222-2222-4222-8222-222222222222';
const SONNET = {runner: 'claude', model: 'claude-t-sonnet'}, GPT_A = {runner: 'codex', model: 'gpt-t-a'};
const GPT_B = {runner: 'codex', model: 'gpt-t-b'}, GLM = {runner: 'codex', model: 'zai/glm-t-a'};
const models = list => list.map(model => ({model, efforts: []}));
const CELLS = ['presetSource', 'settingsPreset', 'presetWorkKey', 'extraReviewerIndex', 'reviewFor'];
const cellsOf = start => Object.fromEntries(CELLS.filter(key => key in start).map(key => [key, start[key]]));

function rig({role, profile, choice, startExtra, resumed = true}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-recovery-preset-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({
    version: 1, revision: 5, activePreset: 'A', families: DEFAULT_FAMILIES, blocked: [], extraReviewers: [GLM],
    runners: {codex: {spawn: 'codex --model {model}', models: models(['gpt-t-a', 'gpt-t-b', 'zai/glm-t-a'])},
      claude: {spawn: 'claude --model {model}', models: models(['claude-t-sonnet'])}},
    presets: {A: {roles: {worker: SONNET, reviewer: GPT_A}}, C: {roles: {worker: GPT_B, reviewer: GPT_A}}}}));
  const settings = readSettings(home), session = `kadan-${role}`;
  // 검수 대상 작업자(살아 있음)와 복원할 역할.
  appendLedger({kind: 'start', floor: 'tmux', role: 't-작업자', session: 'kadan-t-작업자', cwd: home, panePid: '41', by: 'lead',
    cmd: fillLaunchCommand(settings, SONNET), roleProfile: 'worker', settingsRevision: 5}, home);
  appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: home, panePid: '20',
    // 이어 연 세션은 복원 기록과 같은 꼴(실행 파일 절대경로)로 떠 있던 것으로 둔다: 복원 앞뒤 명령이 같아야 결과를 글자까지 견줄 수 있다.
    cmd: resumed ? `'/tools/codex' 'resume' '${ID}' '--model' '${choice.model}'` : fillLaunchCommand(settings, choice),
    roleProfile: profile, by: 'lead', rottieTerminalId: 'old', harness: choice.runner, model: choice.model, settingsRevision: 5,
    ...startExtra}, home);
  const startNow = () => readLedger(home).findLast(e => e.kind === 'start' && e.role === role);
  let pane = null, pid = 30, terminal = 0;
  const deps = {home, livePane: () => pane, warn: () => {},
    create: () => { pane = {pid: String(pid), dead: false, created: String(pid)}; return {panePid: String(pid++)}; },
    spawn: () => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: `new-${++terminal}`}}})})};
  const restore = (terminalId = 'old', model = choice.model) => {
    const context = inspectRecovery({terminal: terminalId}, deps);
    pane = null;
    return restoreRecovery({context: JSON.stringify(context), 'rottie-bin': '/fixture/rottie',
      command: `exec '/tools/codex' 'resume' '${ID}' '--model' '${model}'`, 'allow-reuse': 'false'}, deps);
  };
  let cards = 0;
  // 업무에 연결하지 않은 카드를 실제 발령 경로로 보낸다. 결과를 {발령됨, 검사 기록} 또는 {거절 문구}로 돌려준다.
  const dispatch = step => {
    const store = new CardStore(home), id = `card-${++cards}`;
    const card = store.create({repo: 'test', id, repoPath: home, body: '# 시험'});
    store.update(card.key, {status: 'assigned', role, board: 'test', scope: '시험', rallyId: 'test', rallyTitle: '복원',
      rallyRound: '1', rallyStep: step}, {revision: 1, note: '시험 배정'});
    const pidOf = name => (name === session ? String(startNow().panePid) : '41');
    try {
      guardedSend({floor: {name: 'fake', alive: () => true, pid: pidOf, send: () => ({})}, session, role, message: '시험', taskId: id,
        recordedPid: pidOf(session), env: {...process.env, KADAN_HOME: home, KADAN_ROLE: 'lead'}, readEntries: () => readLedger(home),
        record: e => appendLedger(e, home), saveBody: () => {}});
    } catch (error) { return {refused: error.message.split('\n')[0]}; }
    const sent = readLedger(home).findLast(e => e.kind === 'send' && e.taskId === id);
    return {sent: true, guard: sent.runnerGuard ?? null, preset: sent.settingsPreset ?? null};
  };
  return {restore, dispatch, startNow};
}

test('기본이 아닌 프리셋으로 띄운 작업자: 복원 앞뒤(두 번째 복원 포함) 발령 검사 결과가 같다', () => {
  const extra = {presetSource: 'preset', settingsPreset: 'C', presetWorkKey: 'repo/w1'};
  const r = rig({role: 'p-작업자', profile: 'worker', choice: GPT_B, startExtra: extra});
  const before = r.dispatch('implementation');
  assert.equal(before.sent, true, before.refused);
  const first = r.restore();
  assert.deepEqual(cellsOf(r.startNow()), extra);
  assert.deepEqual(r.dispatch('implementation'), before);
  r.restore(first.terminalId);
  assert.deepEqual(cellsOf(r.startNow()), extra);
  assert.deepEqual(r.dispatch('implementation'), before);
});

test('추가 검수자 목록에서 뜬 검수자: 복원 앞뒤 발령 검사 결과가 같다', () => {
  const extra = {extraReviewerIndex: 1, reviewFor: {role: 't-작업자'}};
  const r = rig({role: 't-검수자-2', profile: 'reviewer', choice: GLM, startExtra: extra});
  const before = r.dispatch('review');
  assert.equal(before.sent, true, before.refused);
  assert.equal(before.guard?.extraReviewerIndex, 1);
  r.restore();
  assert.deepEqual(cellsOf(r.startNow()), extra);
  assert.deepEqual(r.dispatch('review'), before);
});

// 새 대화로 띄운 세션(설정 틀 그대로)은 복원 명령의 실행 파일 절대경로가 설정 명령과 달라, 칸과 무관하게 "강도·인자만 다름" 경고가
// 새로 붙는다(막지 않는다). `resume <대화>`만 더 붙는 restart·reopen에는 이 경고가 없다(KDN-TODO-428). 위 두 시험은 처음부터 이어 연 세션이라 앞뒤 결과가 글자까지 같다.
test('새 대화로 띄운 세션: 복원 뒤에도 거절되지 않고 인자 차이 경고로 통과한다', () => {
  for (const [step, input] of [
    ['implementation', {role: 'p-작업자', profile: 'worker', choice: GPT_B, startExtra: {presetSource: 'preset', settingsPreset: 'C'}}],
    ['review', {role: 't-검수자-2', profile: 'reviewer', choice: GLM, startExtra: {extraReviewerIndex: 1, reviewFor: {role: 't-작업자'}}}]]) {
    const r = rig({...input, resumed: false});
    const before = r.dispatch(step);
    assert.deepEqual([before.sent, before.guard?.result ?? 'pass'], [true, 'pass'], before.refused);
    r.restore();
    const after = r.dispatch(step);
    assert.equal(after.sent, true, after.refused);
    assert.deepEqual([after.guard.result, after.guard.code], ['warn', 'effort-or-args']);
  }
});

test('칸이 없던 세션에는 복원이 칸을 만들지 않고, 활성 프리셋과 다르면 복원 앞뒤 모두 거절한다', () => {
  const r = rig({role: 'n-작업자', profile: 'worker', choice: GPT_B, startExtra: {}});
  const before = r.dispatch('implementation');
  assert.match(before.refused, /카드 발령 거절: 옛 실행기·모델 세션이다/);
  r.restore();
  assert.deepEqual(cellsOf(r.startNow()), {});
  assert.match(r.dispatch('implementation').refused, /카드 발령 거절: 옛 실행기·모델 세션이다/);
});
