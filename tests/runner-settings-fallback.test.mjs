import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {blockModel, editFallback, initSettings, launchForFallback, parseFallbackSpec, readSettings, setFallback, setFavorites, setRole, setRunnerModel, watchJudgeChain, WATCH_MAX_ATTEMPTS} from '../src/runner-settings.mjs';
import {readLedger} from '../src/ledger.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const codexModels = [
  {slug:'xai/grok-4.7-build-fast', supported_reasoning_levels:['low','medium','high','xhigh'].map(effort=>({effort}))},
  {slug:'gpt-6-sol', supported_reasoning_levels:['low','medium','high'].map(effort=>({effort}))},
  {slug:'gpt-6-astra', supported_reasoning_levels:['low','medium'].map(effort=>({effort}))},
  {slug:'zai/glm-5.3', supported_reasoning_levels:['medium','high'].map(effort=>({effort}))},
  {slug:'mystery-model', supported_reasoning_levels:['medium'].map(effort=>({effort}))},
];
// 작업자 grok, 검수자 gpt, astra는 검수자 금지, devin은 강도 없는 실측 모델 하나. revision 6.
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-rs-fallback-'));
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners:[
    {id:'codex', spawn:'codex -p lite --model {model} -c model_reasoning_effort="{effort}"'},
    {id:'devin', spawn:'devin --model {model} --permission-mode dangerous'},
  ]}));
  const cache = path.join(home, 'models_cache.json');
  fs.writeFileSync(cache, JSON.stringify({models:codexModels}));
  const records = [];
  const options = {readCodexModels: () => ({models:codexModels})};
  const meta = revision => ({revision, by:'kyle', reason:'시험', record:e => records.push(e), ...options});
  initSettings(home, {by:'kyle', reason:'시작', record:e => records.push(e)});
  setRole(home, {role:'worker', runner:'codex', model:'xai/grok-4.7-build-fast', effort:'xhigh', ...meta(1)});
  setRole(home, {role:'reviewer', runner:'codex', model:'gpt-6-sol', effort:'medium', ...meta(2)});
  blockModel(home, {model:'gpt-6-astra', roles:'reviewer', ...meta(3)});
  setRunnerModel(home, {runner:'devin', model:'swe-2-max', efforts:'', ...meta(4)});
  setRole(home, {role:'conductor', runner:'codex', model:'gpt-6-sol', effort:'high', ...meta(5)});
  return {home, cache, records, meta, options};
}

test('폴백 목록 형식과 한 번 조작(추가·삭제·위로·아래로)의 번호 확인', () => {
  assert.deepEqual(parseFallbackSpec('devin:swe-2-max, codex:zai/glm-5.3:high'), [{runner:'devin', model:'swe-2-max'}, {runner:'codex', model:'zai/glm-5.3', effort:'high'}]);
  assert.deepEqual(parseFallbackSpec(''), []);
  assert.throws(() => parseFallbackSpec('codex'), /실행기:모델/);
  assert.throws(() => parseFallbackSpec('codex:a:b:c'), /실행기:모델/);
  const a = {model:'a'}, b = {model:'b'}, c = {model:'c'};
  assert.deepEqual(editFallback([a, b], {op:'add', item:c}), [a, b, c]);
  assert.deepEqual(editFallback([a, b, c], {op:'up', index:'3'}), [a, c, b]);
  assert.deepEqual(editFallback([a, b, c], {op:'down', index:'1'}), [b, a, c]);
  assert.deepEqual(editFallback([a, b, c], {op:'remove', index:'2'}), [a, c]);
  assert.throws(() => editFallback([a], {op:'remove', index:'2'}), /없는 폴백 번호: 2 — 가능: 1\.\.1/);
  assert.throws(() => editFallback([], {op:'up', index:'1'}), /없는 폴백 번호/);
  assert.throws(() => editFallback([a, b], {op:'up', index:'1'}), /위로 옮길 수 없다/);
  assert.throws(() => editFallback([a, b], {op:'down', index:'2'}), /아래로 옮길 수 없다/);
  assert.throws(() => editFallback([a], {op:'swap', index:'1'}), /알 수 없는/);
});

test('폴백 저장은 항목마다 선택지·강도·정책을 검사하고 이유·revision·중복·변화 없음을 거부한다', () => {
  const f = fixture();
  const set = (role, items, revision = 6, extra = {}) => setFallback(f.home, {role, items, ...f.meta(revision), ...extra});
  assert.throws(() => set('butler', []), /역할은/);
  assert.throws(() => set('secretary', []), /비서는 대체 후보가 없다/);
  assert.throws(() => set('worker', [{runner:'codex', model:'gpt-9-nowhere', effort:'low'}]), /폴백 1번: codex에서 고를 수 없는 모델/);
  assert.throws(() => set('worker', [{runner:'devin', model:'swe-2-max'}, {runner:'codex', model:'zai/glm-5.3', effort:'xhigh'}]), /폴백 2번: .*지원하지 않는 강도/);
  assert.throws(() => set('worker', [{runner:'devin', model:'swe-2-max', effort:'high'}]), /강도를 받지 않는다/);
  assert.throws(() => set('worker', [{runner:'nobody', model:'x'}]), /등록되지 않은 실행기/);
  assert.throws(() => set('reviewer', [{runner:'codex', model:'gpt-6-astra', effort:'low'}]), /정책으로 막은 모델/);
  assert.throws(() => set('worker', [{runner:'devin', model:'swe-2-max'}, {runner:'devin', model:'swe-2-max'}]), /두 번/);
  assert.throws(() => set('worker', [{runner:'devin', model:'swe-2-max'}], 5), /다시 읽고/);
  assert.throws(() => set('worker', [{runner:'devin', model:'swe-2-max'}], 6, {reason:' '}), /이유/);
  assert.throws(() => set('worker', []), /바뀐 것이 없다/);
  const saved = set('worker', [{runner:'devin', model:'swe-2-max'}]);
  assert.equal(saved.revision, 7);
  assert.deepEqual(readSettings(f.home).presets['기본'].fallback.worker, [{runner:'devin', model:'swe-2-max'}]);
  const event = f.records.at(-1);
  assert.deepEqual({action:event.action, role:event.role, preset:event.preset, before:event.before, after:event.after},
    {action:'fallback', role:'worker', preset:'기본', before:[], after:[{runner:'devin', model:'swe-2-max'}]});
  // 빈 목록은 비운다.
  set('worker', [], 7);
  assert.equal(readSettings(f.home).presets['기본'].fallback.worker, undefined);
});

test('계열: 폴백 겹침은 저장하고 다른 계열 검수자 후보가 없을 때만 경고한다', () => {
  const f = fixture();
  const set = (role, items, revision) => setFallback(f.home, {role, items, ...f.meta(revision)});
  // 검수자 폴백이 작업자 1순위와 같아도 다른 계열인 검수자 1순위가 있다.
  assert.equal(set('reviewer', [{runner:'codex', model:'zai/glm-5.3', effort:'high'},
    {runner:'codex', model:'xai/grok-4.7-build-fast', effort:'low'}], 6).warnings, undefined);
  // 작업자 폴백과 검수자 1순위가 같아도 다른 계열 검수자 폴백이 있다.
  assert.equal(set('worker', [{runner:'codex', model:'gpt-6-astra', effort:'low'}], 7).warnings, undefined);
  const warning = set('reviewer', [], 8);
  assert.match(warning.warnings.join(' '), /작업자 후보 gpt-6-astra에 맞는 다른 계열 검수자 없음/);
  assert.deepEqual(f.records.at(-1).warnings, warning.warnings);
  // 모르는 계열은 저장을 막지 않는다. 일반감독 폴백도 저장할 수 있다.
  set('reviewer', [{runner:'codex', model:'zai/glm-5.3', effort:'high'},
    {runner:'codex', model:'mystery-model', effort:'medium'}], 9);
  set('conductor', [{runner:'codex', model:'xai/grok-4.7-build-fast', effort:'low'}], 10);
  // 작업자 1순위와 검수자 폴백은 같아도 검수자 1순위(gpt)가 다르므로 통과.
  setRole(f.home, {role:'worker', runner:'codex', model:'zai/glm-5.3', effort:'high', ...f.meta(11)});
  assert.equal(readSettings(f.home).presets['기본'].roles.worker.model, 'zai/glm-5.3');
});

test('N번째 폴백으로 실행 명령을 채우고 없는 번호는 거부한다', () => {
  const f = fixture();
  setFallback(f.home, {role:'worker', items:[{runner:'devin', model:'swe-2-max'}, {runner:'codex', model:'zai/glm-5.3', effort:'high'}], ...f.meta(6)});
  const settings = readSettings(f.home);
  const second = launchForFallback(settings, 'worker', 2);
  assert.equal(second.cmd, 'codex -p lite --model zai/glm-5.3 -c model_reasoning_effort="high" --no-alt-screen');
  assert.equal(second.fallbackIndex, 2); assert.equal(second.revision, 7); assert.equal(second.preset, '기본');
  assert.equal(launchForFallback(settings, 'worker', '1').cmd, 'devin --model swe-2-max --permission-mode dangerous');
  for (const n of [0, 3, 'x', '1.5']) assert.throws(() => launchForFallback(settings, 'worker', n), /없는 폴백 번호/);
  assert.throws(() => launchForFallback(settings, 'reviewer', 1), /비어 있다/);
  assert.throws(() => launchForFallback(settings, 'secretary', 1), /역할 프로필/);
  assert.throws(() => launchForFallback(null, 'worker', 1), /설정/);
});

test('CLI: runners fallback·show와 start --fallback N (이유 필수, --cmd 함께 불가, 없는 번호 거부, 기록)', () => {
  const f = fixture();
  const socket = `runner-fallback-test-${process.pid}-${Date.now()}`;
  const env = {...process.env, KADAN_HOME:f.home, KADAN_SOCKET:socket, KADAN_FLOOR:'tmux', KADAN_WINDOW:'none', KADAN_CODEX_MODELS_CACHE:f.cache, KADAN_ROLE:'시험-슈퍼'};
  delete env.KADAN_LITE_HOME;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding:'utf8', timeout:15000});
  const ok = (...args) => { const p = run(...args); assert.equal(p.status, 0, p.stderr); return p.stdout; };
  const alive = name => spawnSync('tmux', ['-L', socket, 'has-session', '-t', `=kadan-${name}`]).status === 0;
  try {
    assert.match(run('runners', 'fallback', 'worker', '--revision', '6', '--reason', '시험').stderr, /--set/);
    ok('runners', 'fallback', 'worker', '--set', 'devin:swe-2-max,codex:zai/glm-5.3:high', '--revision', '6', '--reason', '1순위 쿼터 대비');
    const shown = JSON.parse(ok('runners', 'show'));
    assert.deepEqual(shown.fallback.worker.map(x => x.cmd), ['devin --model swe-2-max --permission-mode dangerous', 'codex -p lite --model zai/glm-5.3 -c model_reasoning_effort="high" --no-alt-screen']);
    const event = readLedger(f.home).filter(e => e.kind === 'runner-settings').at(-1);
    assert.equal(event.action, 'fallback'); assert.equal(event.by, '시험-슈퍼'); assert.equal(event.reason, '1순위 쿼터 대비');

    // 거부 경우는 세션을 만들지 않는다.
    const refused = [
      [['--fallback', '2'], /--reason/],
      [['--fallback', '2', '--reason', '429', '--cmd', 'cat'], /함께 쓸 수 없다|--reason/],
      [['--fallback', '3', '--reason', '429'], /없는 폴백 번호: 3 — 가능: 1\.\.2/],
      [['--fallback', '0', '--reason', '429'], /번호가 필요/],
      [['--fallback', '--reason', '429'], /번호가 필요/],
    ];
    for (const [flags, pattern] of refused) {
      const p = run('start', 'rs-fb-no', '--hidden', '--profile', 'worker', ...flags);
      assert.notEqual(p.status, 0, flags.join(' ')); assert.match(p.stderr, pattern);
      assert.equal(alive('rs-fb-no'), false);
    }
    const noProfile = run('start', 'rs-fb-no', '--hidden', '--fallback', '1', '--reason', '429');
    assert.notEqual(noProfile.status, 0); assert.match(noProfile.stderr, /--profile/);

    // 가짜 실행기로 실제 세션을 띄워 2번 폴백 명령이 쓰였는지 본다.
    const fake = path.join(f.home, 'fake-codex');
    fs.writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', {mode:0o755});
    const file = path.join(f.home, 'runner-settings.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    settings.runners.codex.spawn = `${fake} --model {model} -c model_reasoning_effort="{effort}"`;
    fs.writeFileSync(file, JSON.stringify(settings));
    ok('start', 'rs-fb-ok', '--hidden', '--profile', 'worker', '--fallback', '2', '--reason', '1순위 429 확인');
    assert.equal(alive('rs-fb-ok'), true);
    const start = readLedger(f.home).filter(e => e.kind === 'start' && e.role === 'rs-fb-ok').at(-1);
    assert.equal(start.launchSource, 'fallback'); assert.equal(start.fallbackIndex, 2);
    assert.equal(start.fallbackReason, '1순위 429 확인'); assert.equal(start.settingsRevision, 7); assert.equal(start.settingsPreset, '기본');
    assert.equal(start.cmd, `${fake} --model zai/glm-5.3 -c model_reasoning_effort="high"`);
    assert.equal(start.settingsCmd, `${fake} --model xai/grok-4.7-build-fast -c model_reasoning_effort="xhigh"`);
    // 이미 떠 있는 세션에는 폴백을 쓰지 않는다.
    const reuse = run('start', 'rs-fb-ok', '--hidden', '--profile', 'worker', '--fallback', '1', '--reason', '다시');
    assert.notEqual(reuse.status, 0); assert.match(reuse.stderr, /이미 살아 있음/);
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server']);
  }
});

test('즐겨찾기: 역할과 무관한 조합 목록 — 선택지·강도는 검사하고 차단은 보지 않으며, 중복·변화 없음·이유·revision을 거부한다', () => {
  const f = fixture();
  const set = (items, revision = 6, extra = {}) => setFavorites(f.home, {items, ...f.meta(revision), ...extra});
  assert.throws(() => set([{runner:'codex', model:'gpt-9-nowhere', effort:'low'}]), /즐겨찾기 1번: codex에서 고를 수 없는 모델/);
  assert.throws(() => set([{runner:'codex', model:'gpt-6-sol', effort:'xhigh'}]), /지원하지 않는 강도/);
  assert.throws(() => set([{runner:'devin', model:'swe-2-max', effort:'high'}]), /강도를 받지 않는다/);
  assert.throws(() => set([{runner:'devin', model:'swe-2-max'}], 5), /현재 revision 6/);
  assert.throws(() => set([{runner:'devin', model:'swe-2-max'}], 6, {reason:' '}), /이유/);
  assert.throws(() => set([{runner:'devin', model:'swe-2-max'}, {runner:'devin', model:'swe-2-max'}]), /이미 즐겨찾기에 있다/);
  assert.throws(() => set([]), /바뀐 것이 없다/);
  // 검수자에게 막힌 astra도 즐겨찾기에는 넣을 수 있다 — 역할에 저장할 때 다시 막힌다.
  const next = set([{runner:'codex', model:'gpt-6-astra', effort:'low'}, {runner:'devin', model:'swe-2-max', effort:''}]);
  assert.deepEqual(next.favorites, [{runner:'codex', model:'gpt-6-astra', effort:'low'}, {runner:'devin', model:'swe-2-max'}]);
  assert.equal(next.revision, 7);
  const event = f.records.at(-1);
  assert.deepEqual([event.kind, event.action, event.revision, event.before, event.after.length], ['runner-settings', 'favorite', 7, [], 2]);
  assert.throws(() => setRole(f.home, {role:'reviewer', runner:'codex', model:'gpt-6-astra', effort:'low', ...f.meta(7)}), /정책으로 막은 모델/);
  assert.equal(set([], 7).favorites, undefined);
});

test('즐겨찾기 명령: runners favorite --set 저장, show에 보이고 빈 글이면 비운다', () => {
  const f = fixture();
  const env = {...process.env, KADAN_HOME:f.home, KADAN_CODEX_MODELS_CACHE:f.cache, KADAN_ROLE:''};
  const run = (...args) => spawnSync(process.execPath, [cli, 'runners', ...args], {env, encoding:'utf8'});
  const added = run('favorite', '--set', 'devin:swe-2-max,codex:zai/glm-5.3:high', '--revision', '6', '--reason', '자주 씀');
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(JSON.parse(run('show').stdout).favorites, [{runner:'devin', model:'swe-2-max'}, {runner:'codex', model:'zai/glm-5.3', effort:'high'}]);
  assert.equal(run('favorite', '--revision', '7', '--reason', '비움').status, 1);
  assert.equal(run('favorite', '--set', '', '--revision', '7', '--reason', '비움').status, 0);
  assert.deepEqual(JSON.parse(run('show').stdout).favorites, []);
});

test('감시 AI(watch): codex만 고르고, 1순위+폴백을 상한까지 호출 순서로 만든다', () => {
  const f = fixture();
  assert.equal(watchJudgeChain(readSettings(f.home)), null, 'watch 값이 없으면 감시 프로필 값을 쓴다');
  assert.throws(() => setRole(f.home, {role:'watch', runner:'devin', model:'swe-2-max', ...f.meta(6)}), /감시 AI는 codex/);
  setRole(f.home, {role:'watch', runner:'codex', model:'zai/glm-5.3', effort:'high', ...f.meta(6)});
  assert.throws(() => setFallback(f.home, {role:'watch', items:[{runner:'devin', model:'swe-2-max'}], ...f.meta(7)}), /폴백 1번: 감시 AI는 codex/);
  // 감시 AI는 자기 검수와 무관하다: 작업자와 같은 계열(grok)도 막지 않는다.
  setFallback(f.home, {role:'watch', items:parseFallbackSpec('codex:xai/grok-4.7-build-fast:low,codex:gpt-6-sol:high,codex:mystery-model:medium'), ...f.meta(7)});
  const chain = watchJudgeChain(readSettings(f.home));
  assert.equal(chain.length, WATCH_MAX_ATTEMPTS);
  assert.deepEqual(chain.map(c => [c.model, c.effort, c.fallbackIndex]), [['zai/glm-5.3', 'high', 0], ['xai/grok-4.7-build-fast', 'low', 1], ['gpt-6-sol', 'high', 2]]);
  assert.equal(chain[0].revision, 8);
  // 세션으로 띄우는 역할이 아니므로 start --fallback 대상이 아니다.
  assert.throws(() => launchForFallback(readSettings(f.home), 'watch', 1), /역할 프로필/);
  const out = spawnSync(process.execPath, [cli, 'runners', 'show'], {env:{...process.env, KADAN_HOME:f.home, KADAN_CODEX_MODELS_CACHE:f.cache}, encoding:'utf8'});
  assert.equal(out.status, 0, out.stderr);
  const shown = JSON.parse(out.stdout);
  assert.match(shown.launch.watch, /KADAN_JUDGE_MODEL=zai\/glm-5.3 KADAN_JUDGE_EFFORT=high/);
  assert.match(shown.fallback.watch[0].cmd, /KADAN_JUDGE_MODEL=xai\/grok-4.7-build-fast/);
});

// ---- KDN-TODO-1173: 저장한 뒤 실행기의 모델 목록에서 빠진 대체 후보 ----
// 가짜 실행기(잠자는 스크립트)와 격리 tmux 소켓, 임시 폴더의 모델 목록 파일만 쓴다.
const FIX = "--revision N --reason <이유>", CHANGE = "--set '<실행기:모델[:강도],…>'";
function fallbackRig() {
  const f = fixture(), file = path.join(f.home, 'runner-settings.json'), fake = path.join(f.home, 'fake-runner');
  fs.writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', {mode:0o755});
  const glm = {runner:'codex', model:'zai/glm-5.3', effort:'high'}, swe = {runner:'devin', model:'swe-2-max'};
  setFallback(f.home, {role:'worker', items:[swe, glm], ...f.meta(6)});
  const edit = change => {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(s);
    fs.writeFileSync(file, JSON.stringify(s));
  };
  edit(s => {
    s.runners.codex.spawn = `${fake} --model {model} -c model_reasoning_effort="{effort}"`;
    s.runners.devin.spawn = `${fake} --model {model}`;
    s.presets.B = structuredClone(s.presets['기본']);
    s.presets.B.roles['worker-hard'] = s.presets.B.roles.worker;
    s.presets.B.fallback['worker-hard'] = [glm];
  });
  const socket = `runner-unlisted-${process.pid}-${Date.now()}`;
  const env = {...process.env, KADAN_HOME:f.home, KADAN_SOCKET:socket, KADAN_FLOOR:'tmux', KADAN_WINDOW:'none',
    KADAN_CODEX_MODELS_CACHE:f.cache, KADAN_ROLE:'시험-슈퍼', KADAN_ALT_CHECK_MS:'0',
    KADAN_TRUST_TRIES:'1', KADAN_TRUST_INTERVAL_MS:'1'};
  for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_LITE_HOME']) delete env[name];
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding:'utf8', timeout:15000});
  const start = (role, ...args) => run('start', role, '--hidden', '--no-prompt', '--profile', 'worker', ...args);
  const alive = role => spawnSync('tmux', ['-L', socket, 'has-session', '-t', `=kadan-${role}`], {env}).status === 0;
  const starts = role => readLedger(f.home).filter(e => e.kind === 'start' && e.role === role && e.cmd);
  return {...f, edit, run, start,
    list: models => fs.writeFileSync(f.cache, JSON.stringify({models})),
    refused(role, expected, ...args) {
      const p = start(role, ...args);
      assert.deepEqual([p.status, alive(role), starts(role).length], [2, false, 0], `${role} ${p.stderr}`);
      assert.equal(lastLine(p), expected);
    },
    started(role, ...args) {
      const p = start(role, ...args);
      assert.deepEqual([p.status, alive(role), starts(role).length], [0, true, 1], `${role} ${p.stderr}`);
      return starts(role)[0];
    },
    cleanup: () => spawnSync('tmux', ['-L', socket, 'kill-server'], {env})};
}
// 앞줄에는 역할 이름 안내가 붙을 수 있다.
const lastLine = p => p.stderr.trim().split('\n').at(-1).replace(/^오류: /u, '');
const without = model => codexModels.filter(item => item.slug !== model);

test('1173 모델 목록을 읽었는데 대체 후보가 없으면 세션을 만들기 전에 거절하고 고칠 명령을 알린다(codex 목록 파일·등록 목록)', () => {
  const r = fallbackRig();
  try {
    r.list(without('zai/glm-5.3'));
    const codex = (slot, at = '') => `모델 목록에 없는 모델: zai/glm-5.3 — 지금 codex에서 고를 수 없다 (${slot}). 다른 번호를 고르거나, `
      + `kadan runners fallback ${slot.split(' ')[0]}${at} ${CHANGE} ${FIX}로 목록을 바꿔라`;
    r.refused('un-codex', codex('worker 폴백 2번'), '--fallback', '2', '--reason', '429');
    r.refused('un-hard', codex('worker-hard 폴백 1번', ' --preset B'),
      '--preset', 'B', '--difficulty', 'hard', '--fallback', '1', '--reason', '429');
    // 직접 등록하는 실행기: 목록에 있으면 뜨고, 빠지면 거절하며, 안내한 등록 명령을 그대로 치면 다시 뜬다.
    r.started('un-listed', '--fallback', '1', '--reason', '429');
    r.edit(s => { s.runners.devin.models = []; });
    r.refused('un-devin', '모델 목록에 없는 모델: swe-2-max — 지금 devin에서 고를 수 없다 (worker 폴백 1번). 다른 번호를 고르거나, '
      + `kadan runners fallback worker ${CHANGE} ${FIX}로 목록을 바꾸거나, `
      + `kadan runners model devin swe-2-max ${FIX}로 모델을 등록해라`, '--fallback', '1', '--reason', '429');
    const added = r.run('runners', 'model', 'devin', 'swe-2-max', '--revision', '7', '--reason', '다시 등록');
    assert.equal(added.status, 0, added.stderr);
    r.started('un-devin', '--fallback', '1', '--reason', '429');
  } finally { r.cleanup(); }
});

test('1173 모델 목록을 읽지 못하면 거절하지 않고 전처럼 띄운다(파일 없음·깨진 JSON·배열 아님)', () => {
  const r = fallbackRig();
  try {
    const go = role => assert.equal(r.started(role, '--fallback', '2', '--reason', '429').fallbackIndex, 2);
    go('un-ok');
    const broken = {'un-broken': '{"models":[', 'un-shape': '{"models":{}}', 'un-null': 'null', 'un-empty': ''};
    for (const [role, text] of Object.entries(broken)) {
      fs.writeFileSync(r.cache, text);
      go(role);
    }
    fs.renameSync(r.cache, `${r.cache}.moved`);
    go('un-missing');
  } finally { r.cleanup(); }
});

test('1173 설정값 시작과 --cmd는 목록을 보지 않고, 막은 모델·빈 강도 거절이 먼저다', () => {
  const r = fallbackRig();
  try {
    r.list([]);
    r.started('un-settings');
    r.started('un-cmd', '--cmd', 'sleep 30', '--reason', '직접 지정');
    r.edit(s => { delete s.presets['기본'].fallback.worker[1].effort; });
    const effort = r.start('un-order', '--fallback', '2', '--reason', '429');
    assert.equal(effort.status, 2);
    assert.match(lastLine(effort), /^강도가 비어 있다: worker 폴백 2번/u);
    r.edit(s => { s.blocked.push({model:'zai/glm-5.3', reason:'시험 차단'}); });
    const blocked = r.start('un-order', '--fallback', '2', '--reason', '429');
    assert.equal(blocked.status, 2);
    assert.match(lastLine(blocked), /^정책으로 막은 모델: zai\/glm-5\.3/u);
  } finally { r.cleanup(); }
});
