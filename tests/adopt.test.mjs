import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptCommand, adoptPrompt, detectConversation, detectForAdopt, findClaudeTranscript, runAdopt } from '../src/adopt.mjs';
import { inspectCardSendIdentity } from '../src/ai-identity.mjs';

test('실행기별 복제 이어 열기 명령: 모델은 필수이고 카드 전송 신원 확인을 통과한다', () => {
  const claude = adoptCommand({ harness: 'claude', id: 'e74e6592-6339-4e1f-8611-cbd7b3dcada0', model: 'opus', effort: 'high' });
  assert.equal(claude, 'claude --resume e74e6592-6339-4e1f-8611-cbd7b3dcada0 --fork-session --model opus --effort high');
  const codex = adoptCommand({ harness: 'codex', id: '019a-uuid', model: 'gpt-6-astra', effort: 'high' });
  assert.equal(codex, 'codex fork 019a-uuid --model gpt-6-astra -c model_reasoning_effort=high');
  for (const cmd of [claude, codex]) {
    const identity = inspectCardSendIdentity({ entries: [{ kind: 'start', session: 'kadan-r', panePid: '1', cmd }], session: 'kadan-r', currentPid: '1' });
    assert.equal(identity.ok, true, cmd);
  }
  const big = adoptCommand({ harness: 'claude', id: 'abc', model: 'claude-opus-5-5[1m]' });
  assert.equal(big, "claude --resume abc --fork-session --model 'claude-opus-5-5[1m]'", '큰 문맥 모델은 따옴표로 감싼다');
  assert.equal(inspectCardSendIdentity({ entries: [{ kind: 'start', session: 'kadan-r', panePid: '1', cmd: big }], session: 'kadan-r', currentPid: '1' }).model, 'claude-opus-5-5[1m]');
  assert.throws(() => adoptCommand({ harness: 'claude', id: 'x', model: "m'; echo" }), /--model/);
  assert.throws(() => adoptCommand({ harness: 'claude', id: 'x' }), /--model이 필요하다/);
  assert.throws(() => adoptCommand({ harness: 'claude', id: 'x; rm -rf ~', model: 'opus' }), /대화 ID/);
  assert.throws(() => adoptCommand({ harness: 'gemini', id: 'x', model: 'm' }), /--harness/);
  assert.throws(() => adoptCommand({ harness: 'claude', id: 'x', model: 'm', effort: 'high; echo' }), /--effort/);
});

test('지금 대화 ID는 Claude Code가 넘겨준 값에서 읽고, 모르면 null', () => {
  assert.deepEqual(detectConversation({ CLAUDE_CODE_SESSION_ID: 'abc-1' }), { harness: 'claude', id: 'abc-1' });
  assert.deepEqual(detectConversation({ CLAUDE_CODE_SESSION_ID: 'abc-1', CLAUDE_EFFORT: 'high' }), { harness: 'claude', id: 'abc-1', effort: 'high' }, '지금 강도를 이어받는다');
  assert.deepEqual(detectConversation({ CLAUDE_CODE_SESSION_ID: 'abc-1', CLAUDE_EFFORT: 'x y' }), { harness: 'claude', id: 'abc-1' });
  assert.equal(detectConversation({}), null);
});

function fakes({ alive = false, screen = '› ' } = {}) {
  const calls = { start: [], send: [], log: [] };
  return {
    calls,
    deps: {
      floor: { alive: () => alive, read: () => screen },
      sessionName: (role) => 'kadan-' + role,
      start: (argv, flags) => calls.start.push({ argv, flags }),
      send: (m) => calls.send.push(m),
      log: (line) => calls.log.push(line),
      sleep: () => {},
      findTranscript: () => ({ ok: true }),
    },
  };
}

test('adopt: 감독 프로필·상위 @user·이유를 붙여 start하고, 화면이 뜨면 첫 안내를 보낸다', () => {
  const { calls, deps } = fakes();
  const out = runAdopt({ role: '감독-버튼', flags: { model: 'opus' }, env: { CLAUDE_CODE_SESSION_ID: 'abc-1', CLAUDE_EFFORT: 'high' }, ...deps });
  assert.equal(calls.start.length, 1);
  assert.deepEqual(calls.start[0].argv, ['감독-버튼']);
  assert.deepEqual(calls.start[0].flags, { cmd: 'claude --resume abc-1 --fork-session --model opus --effort high', profile: 'conductor', parent: '@user', hidden: false, reason: '대화 옮기기(adopt): claude abc-1' });
  assert.equal(out.prompt, 'sent');
  assert.equal(calls.send[0].message, adoptPrompt('감독-버튼', '@user'));
  assert.doesNotMatch(calls.send[0].message, /KADAN:DONE/, '완성된 완료 마커를 지문에 쓰지 않는다');
  assert.ok(calls.log.some((l) => l.includes('원래 대화에서는 이제 지시하지 마세요')));
});

test('adopt: 직접 준 대화 ID·실행기·상위·슈퍼감독 프로필, 첫 안내 생략', () => {
  const { calls, deps } = fakes();
  const out = runAdopt({ role: 'shop-슈퍼', flags: { model: 'gpt-6-astra', resume: '019a', harness: 'codex', parent: '비서', profile: 'super', 'no-prompt': true, hidden: true }, env: {}, ...deps });
  assert.equal(calls.start[0].flags.cmd, 'codex fork 019a --model gpt-6-astra');
  assert.equal(calls.start[0].flags.parent, '비서');
  assert.equal(calls.start[0].flags.profile, 'super');
  assert.equal(calls.start[0].flags.hidden, true);
  assert.equal(out.prompt, 'skipped');
  assert.equal(calls.send.length, 0);
  assert.match(adoptPrompt('shop-슈퍼', '@user', 'super'), /슈퍼감독 'shop-슈퍼'.*kadan-super 스킬/);
  assert.match(adoptPrompt('감독', '@user'), /kadan-conductor 스킬/);
});

test('Claude 대화 기록은 시작 폴더 이름으로 찾고, 다른 폴더면 어디서 시작했는지 알려 주며 거부한다', () => {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-home-'));
  const dir = path.join(userHome, '.claude', 'projects', '-home-someone-dev-my-app');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'abc-1.jsonl'), '');
  assert.deepEqual(findClaudeTranscript({ id: 'abc-1', cwd: '/home/someone/dev/my_app', userHome }), { ok: true }, "'_'도 '-'로 바뀐다");
  assert.deepEqual(findClaudeTranscript({ id: 'abc-1', cwd: '/home/someone/dev/other', userHome }), { ok: false, elsewhere: '-home-someone-dev-my-app' });
  assert.deepEqual(findClaudeTranscript({ id: 'zzz', cwd: '/home/someone/dev/my_app', userHome }), { ok: false, elsewhere: null });
  for (const [found, pattern] of [[{ ok: false, elsewhere: '-home-x' }, /이 폴더에서 시작한 대화가 아니다\(기록 폴더 -home-x\)/], [{ ok: false, elsewhere: null }, /대화 기록을 찾지 못했다/]]) {
    const { calls, deps } = fakes();
    deps.findTranscript = () => found;
    assert.throws(() => runAdopt({ role: 'a', flags: { model: 'm' }, env: { CLAUDE_CODE_SESSION_ID: 'x' }, ...deps }), pattern);
    assert.equal(calls.start.length, 0, '기록이 없으면 창도 관계표도 건드리지 않는다');
  }
});

test('adopt 거부: 대화를 모름·이미 살아 있는 이름·작업자 프로필·모델 없음 — 아무것도 띄우지 않는다', () => {
  for (const [args, pattern] of [
    [{ role: 'a', flags: { model: 'm' }, env: {} }, /옮길 대화를 모른다/],
    [{ role: 'a', flags: { model: 'm', profile: 'worker' }, env: { CLAUDE_CODE_SESSION_ID: 'x' } }, /--profile/],
    [{ role: 'a', flags: {}, env: { CLAUDE_CODE_SESSION_ID: 'x' } }, /--model이 필요하다/],
    [{ role: 'a b', flags: { model: 'm' }, env: { CLAUDE_CODE_SESSION_ID: 'x' } }, /사용법/],
  ]) {
    const { calls, deps } = fakes();
    assert.throws(() => runAdopt({ ...args, ...deps }), pattern);
    assert.equal(calls.start.length, 0);
  }
  const { calls, deps } = fakes({ alive: true });
  assert.throws(() => runAdopt({ role: 'a', flags: { model: 'm' }, env: { CLAUDE_CODE_SESSION_ID: 'x' }, ...deps }), /이미 살아 있음/);
  assert.equal(calls.start.length, 0);
});

test('adopt: 화면이 끝내 안 뜨면 첫 안내를 보내지 않고 알린다', () => {
  let n = 0;
  const { calls, deps } = fakes();
  deps.floor.read = () => 'frame ' + n++;
  const out = runAdopt({ role: 'a', flags: { model: 'm' }, env: { CLAUDE_CODE_SESSION_ID: 'x' }, ...deps });
  assert.equal(out.prompt, 'not-ready');
  assert.equal(calls.send.length, 0);
  assert.ok(calls.log.some((l) => l.includes('첫 안내를 보내지 않았습니다')));
});

test('HW-4: KADAN_FLOOR가 없으면 바닥은 tmux이고 herdr는 명시했을 때만 고르고 rottie는 고를 수 없다(자동 폴백 없음)', async () => {
  const { selectFloorName } = await import('../src/floor.mjs');
  assert.equal(selectFloorName().name, 'tmux');
  assert.equal(selectFloorName('herdr').name, 'herdr');
  assert.throws(() => selectFloorName('rottie'), /KADAN_FLOOR_INVALID/);
  assert.throws(() => selectFloorName('herdr2'), /KADAN_FLOOR_INVALID/);
});

test('HW-4: herdr 바닥에서도 adopt는 같은 start 경로로 복제 명령·프로필·상위를 넘긴다', () => {
  const { calls, deps } = fakes();
  deps.floor.name = 'herdr';
  const out = runAdopt({ role: 'h', flags: { model: 'm', resume: 'abc-1', harness: 'codex', profile: 'super' }, env: {}, ...deps });
  assert.equal(calls.start.length, 1);
  assert.deepEqual(calls.start[0].argv, ['h']);
  assert.equal(calls.start[0].flags.cmd, 'codex fork abc-1 --model m');
  assert.equal(calls.start[0].flags.profile, 'super');
  assert.equal(calls.start[0].flags.parent, '@user');
  assert.equal(out.session, 'kadan-h');
});

test('2026-10-13: inherited permissions reach start and a static onboarding dialog cannot receive acceptance prompt', () => {
  const {calls, deps} = fakes({screen: 'Teach auto mode about your environment?\n1. Yes / 2. Not now'});
  const notices = [], monitors = [];
  const out = runAdopt({role: 'new', flags: {model: 'opus'}, env: {CLAUDE_CODE_SESSION_ID: 'original'},
    ...deps,
    inherit: () => ({permissions: {args: ['--permission-mode', 'bypassPermissions']}}),
    prepare: () => ({id: 'transfer', instruction: 'receiving agent must acknowledge'}),
    notice: note => notices.push(note), monitor: id => monitors.push(id)});
  assert.match(calls.start[0].flags.cmd, /'--permission-mode' 'bypassPermissions'/);
  assert.equal(out.status, 'awaiting-acceptance');
  assert.equal(out.prompt, 'not-ready');
  assert.equal(calls.send.length, 0);
  assert.equal(notices[0].id, 'transfer');
  assert.deepEqual(monitors, ['transfer']);
});

test('adopt 병합: 권한과 우편 이어받기 옵션 및 이름 경고를 함께 보존한다', () => {
  const {calls, deps} = fakes();
  const out = runAdopt({
    ...deps, role: 'new', flags: {model: 'opus', 'inherit-mail': true},
    env: {CLAUDE_CODE_SESSION_ID: 'original'},
    start: (argv, flags) => {
      calls.start.push({argv, flags});
      return {nameWarning: '기존 이름 확인'};
    },
    inherit: () => ({permissions: {args: ['--permission-mode', 'bypassPermissions']}}),
    prepare: () => ({id: 'transfer', instruction: '인수 확인 요청'}),
  });
  assert.equal(calls.start[0].flags['inherit-mail'], true);
  assert.match(calls.start[0].flags.cmd, /'--permission-mode' 'bypassPermissions'/);
  assert.equal(out.nameWarning, '기존 이름 확인');
  assert.equal(out.adoptionId, 'transfer');
  assert.match(calls.send[0].message, /인수 확인 요청/);
});

// KDN-TODO-208: Codex가 밝힌 대화 ID(CODEX_THREAD_ID)도 자동으로 읽는다. 모호하거나 꼴이 이상하면 추측하지 않는다.
test('KDN-TODO-208: CODEX_THREAD_ID로 Codex 대화를 자동 인식하고, 모호하거나 형식이 이상하면 null이다', () => {
  const codex = '019a2b3c-uuid';
  const none = () => null;
  assert.deepEqual(detectConversation({ CODEX_THREAD_ID: codex }), { harness: 'codex', id: codex });
  assert.deepEqual(detectForAdopt({ CODEX_THREAD_ID: codex }, undefined, none), { harness: 'codex', id: codex });
  assert.deepEqual(detectForAdopt({ CODEX_THREAD_ID: codex }, 'codex', none), { harness: 'codex', id: codex });
  for (const bad of ['', 'a b', 'x;id', '../x', '-c', '$(id)', 'a\nb'])
    for (const harness of [undefined, 'codex']) assert.equal(detectForAdopt({ CODEX_THREAD_ID: bad }, harness, none), null, JSON.stringify(bad));
  const both = { CLAUDE_CODE_SESSION_ID: 'claude-1', CODEX_THREAD_ID: codex };
  assert.equal(detectConversation(both), null);
  assert.equal(detectForAdopt(both, 'claude', none).id, 'claude-1');
  assert.equal(detectForAdopt(both, 'codex', none).id, codex);
  assert.equal(detectForAdopt({ CODEX_THREAD_ID: codex }, 'claude', none), null, 'claude를 지정하면 Codex 값을 쓰지 않는다');
  assert.equal(detectForAdopt({ CLAUDE_CODE_SESSION_ID: 'claude-1' }, 'codex', none), null, 'codex를 지정하면 Claude 값을 쓰지 않는다');
});

test('KDN-TODO-208: 모호하면 agy 감지로도 넘어가지 않고, Codex와 agy가 함께 보여도 고르지 않는다', () => {
  const agy = () => ({ harness: 'agy', id: 'agy-1' });
  assert.equal(detectForAdopt({ CLAUDE_CODE_SESSION_ID: 'claude-1', CODEX_THREAD_ID: 'codex-1' }, undefined, agy), null);
  assert.equal(detectForAdopt({ CODEX_THREAD_ID: 'codex-1' }, undefined, agy), null);
  assert.equal(detectForAdopt({ CODEX_THREAD_ID: 'x;id' }, undefined, agy), null, '꼴이 이상한 값을 못 본 척하지 않는다');
  assert.equal(detectForAdopt({ CODEX_THREAD_ID: 'codex-1' }, 'agy', agy).id, 'agy-1');
  assert.equal(detectForAdopt({}, undefined, agy).id, 'agy-1');
});

test('KDN-TODO-208: Codex 안의 take는 --resume 없이 그 대화를 복제하고, 모호하면 아무것도 띄우지 않는다', () => {
  const detect = (env, harness) => detectForAdopt(env, harness, () => null);
  const one = fakes();
  runAdopt({ role: 'a', flags: { model: 'gpt-6' }, env: { CODEX_THREAD_ID: 'codex-1' }, detect, ...one.deps });
  assert.equal(one.calls.start[0].flags.cmd, 'codex fork codex-1 --model gpt-6');
  const two = fakes();
  assert.throws(() => runAdopt({ role: 'a', flags: { model: 'gpt-6' }, detect, ...two.deps,
    env: { CODEX_THREAD_ID: 'codex-1', CLAUDE_CODE_SESSION_ID: 'claude-1' } }), /옮길 대화를 모른다.*--harness claude 또는 codex/);
  assert.equal(two.calls.start.length, 0);
});

// KDN-TODO-559·339: 인수 감시(180초)는 첫 안내를 보낸 뒤에 시작하고, 감시 시작이 실패해도 인수 ID가 오류에 남는다.
function transferRun(over = {}) {
  const { calls, deps } = fakes(over.screen ? { screen: over.screen } : {});
  const order = [];
  const run = () => runAdopt({ role: 'new', flags: { model: 'opus', ...over.flags }, env: { CLAUDE_CODE_SESSION_ID: 'original' }, ...deps,
    prepare: () => ({ id: 'transfer', instruction: '인수 확인' }),
    inherit: () => ({ permissions: { args: [] }, ...(over.sourceWarning ? { sourceWarning: over.sourceWarning } : {}) }),
    send: () => { order.push('send'); over.onSend?.(); },
    notice: () => order.push('notice'),
    monitor: id => { order.push(`monitor:${id}`); over.onMonitor?.(); } });
  return { calls, order, run };
}

test('KDN-TODO-559: 인수 감시는 첫 안내 전송 뒤에 시작하고, 전송이 실패하면 시작하지 않는다', () => {
  const sent = transferRun();
  sent.run();
  assert.deepEqual(sent.order, ['send', 'monitor:transfer']);
  const failed = transferRun({ onSend: () => { throw new Error('전송 실패'); } });
  assert.throws(failed.run, error => error.adoptionId === 'transfer');
  assert.deepEqual(failed.order, ['send']);
  const notReady = transferRun({ screen: 'Yes, I trust this folder' });
  assert.equal(notReady.run().prompt, 'not-ready');
  assert.deepEqual(notReady.order, ['notice', 'monitor:transfer'], '첫 안내를 못 보내도 비서 알림과 감시는 그대로다');
  const silent = transferRun({ flags: { 'no-prompt': true } });
  silent.run();
  assert.deepEqual(silent.order, [], '--no-prompt는 감시도 하지 않는다');
});

test('KDN-TODO-339: 인수 감시 시작이 실패하면 오류에 인수 ID가 붙고, 앞선 비서 알림은 이미 나가 있다', () => {
  const { order, run } = transferRun({ sourceWarning: '원본 탭 확인 필요', onMonitor: () => { throw new Error('감시 실패'); } });
  assert.throws(run, error => error.message === '감시 실패' && error.adoptionId === 'transfer');
  assert.deepEqual(order, ['send', 'notice', 'monitor:transfer']);
});

test('KDN-TODO-544: 사용법 문구의 명령 이름은 take다', () => {
  const { deps } = fakes();
  assert.throws(() => runAdopt({ flags: {}, env: {}, ...deps }), error => /사용법: kadan take /.test(error.message) && !/promote|adopt/.test(error.message));
});

// 1라운드 검수 2639d641-3: 빈 CODEX_THREAD_ID는 설정하지 않은 것과 다르다. 다른 대화로 넘어가지 않는다.
test('KDN-TODO-208: CODEX_THREAD_ID가 빈 값이면 Claude·agy 대화로 넘어가지 않고 null이다', () => {
  const agy = () => ({ harness: 'agy', id: 'agy-1' }), none = () => null;
  const empty = { CODEX_THREAD_ID: '' }, withClaude = { ...empty, CLAUDE_CODE_SESSION_ID: 'claude-1' };
  assert.equal(detectConversation(withClaude), null);
  assert.equal(detectForAdopt(withClaude, undefined, none), null);
  assert.equal(detectForAdopt(empty, undefined, agy), null);
  assert.equal(detectForAdopt(withClaude, 'codex', agy), null);
  // 실행기를 지정하면 그 실행기의 값만 본다.
  assert.equal(detectForAdopt(withClaude, 'claude', none).id, 'claude-1');
  assert.equal(detectForAdopt(empty, 'agy', agy).id, 'agy-1');
  // 설정하지 않았으면 지금처럼 찾는다.
  assert.equal(detectForAdopt({ CLAUDE_CODE_SESSION_ID: 'claude-1' }, undefined, agy).id, 'claude-1');
  assert.equal(detectForAdopt({ CODEX_THREAD_ID: undefined }, undefined, agy).id, 'agy-1');
});
