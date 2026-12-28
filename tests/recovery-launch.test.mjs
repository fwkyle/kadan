import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {inspectRecovery, restoreRecovery} from '../src/recovery.mjs';
import {readCarryOptions, recoveryLaunch} from '../src/recovery-launch.mjs';
import {writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {commandWords, launchIdentityOf} from '../src/ai-identity.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {parseRestoreCommand} from '../src/server-restore-command.mjs';
import {rebuildResumeCommand} from '../src/runner-table.mjs';

const OLD = '11111111-1111-4111-8111-111111111111';
const NOW = '22222222-2222-4222-8222-222222222222';
// Rottie가 살아 있던 프로세스 인자로 다시 만든 꼴: 절대경로 실행 파일, 낱말마다 작은따옴표.
const rottieClaude = (...extra) => ["'/tools/claude'", "'--resume'", `'${NOW}'`, ...extra.map(w => `'${w}'`),
  "'--model'", "'opus'", "'--effort'", "'medium'"].join(' ');
const rottieCodex = (...extra) => ["'/tools/codex'", "'resume'", `'${NOW}'`, ...extra.map(w => `'${w}'`),
  "'--model'", "'fixture-model'"].join(' ');
// 대화를 갈라 연 뒤 권한 옵션이 뒤따르는 시작 명령(옛 홈의 설정 경로 포함).
const FORKED = `claude --settings '/old/home/stop-hook/claude-settings.json' --resume ${OLD} --fork-session`
  + " --model opus --effort medium '--permission-mode' 'bypassPermissions'";

function fixture(originalCmd, {settings = true} = {}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'launch-'));
  if (settings) writeClaudeSettings(home, '/fixture/stop-hook.sh');
  const entries = [{kind: 'start', floor: 'tmux', role: 'lead', session: 'kadan-lead',
    t: '2026-01-01T00:00:00Z', cwd: home, cmd: originalCmd, panePid: '20',
    roleProfile: 'conductor', by: 'owner', rottieTerminalId: 'old'}];
  let pane = null, nextPid = 30, terminal = 0;
  const created = [], warnings = [];
  const deps = {home, entries, read: () => entries, livePane: () => pane,
    create: options => { created.push(options); pane = {pid: String(nextPid), dead: false, created: String(nextPid)};
      return {panePid: String(nextPid++)}; },
    record: entry => entries.push({...entry, t: '2026-01-02T00:00:00Z'}),
    warn: message => warnings.push(message),
    spawn: () => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: `new-${++terminal}`}}})}),
  };
  const restore = (command, terminalId = 'old') => {
    const context = inspectRecovery({terminal: terminalId}, deps);
    pane = null;
    const receipt = restoreRecovery({context: JSON.stringify(context), command: `exec ${command}`,
      'rottie-bin': '/fixture/rottie', 'allow-reuse': 'false'}, deps);
    return {receipt, launched: created.at(-1).cmd, start: entries.findLast(e => e.kind === 'start')};
  };
  return {home, entries, deps, created, warnings, restore, settingsFile: claudeSettingsPath(home)};
}
const hookWords = f => ['--settings', f.settingsFile];

test('the forked-then-permission start keeps its permission mode and gets the current-home hook', () => {
  const f = fixture(FORKED);
  const {launched, start} = f.restore(rottieClaude());
  assert.deepEqual(commandWords(launched), ['/tools/claude', ...hookWords(f), '--resume', NOW,
    '--model', 'opus', '--effort', 'medium', '--permission-mode', 'bypassPermissions']);
  assert.equal(start.cmd, launched);
  assert.equal(start.optionCarry, 'added');
  assert.deepEqual(start.optionCarryKeys, ['permission-mode']);
  assert.equal(launched.includes('/old/home'), false);
  assert.deepEqual(f.warnings, []);
  // 기록된 명령을 나중에 읽는 판독들이 같은 실행기·모델·대화로 읽는다.
  assert.deepEqual(launchIdentityOf(start.cmd), {ok: true, harness: 'claude', model: 'opus'});
  assert.equal(start.conversationMode, conversationOf(rottieClaude()).conversationMode);
  assert.equal(start.conversationRef, NOW);
  const parsed = parseRestoreCommand(start.cmd);
  assert.equal(parsed.id, NOW);
  assert.deepEqual(parsed.options.slice(-2), ['--permission-mode', 'bypassPermissions']);
});

test('a start without permission options gains none', () => {
  const f = fixture('claude --model opus --effort medium');
  const {launched, start} = f.restore(rottieClaude());
  assert.deepEqual(commandWords(launched), ['/tools/claude', ...hookWords(f), '--resume', NOW,
    '--model', 'opus', '--effort', 'medium']);
  assert.equal('optionCarry' in start, false);
  assert.deepEqual(f.warnings, []);
});

test('skip-permissions is carried when missing and left alone when Rottie already kept it', () => {
  const original = 'claude --dangerously-skip-permissions --model opus --effort medium';
  const lost = fixture(original).restore(rottieClaude());
  assert.deepEqual(commandWords(lost.launched).slice(-1), ['--dangerously-skip-permissions']);
  assert.deepEqual(lost.start.optionCarryKeys, ['skip-permissions']);
  const f = fixture(original);
  const kept = f.restore(rottieClaude('--dangerously-skip-permissions'));
  assert.deepEqual(commandWords(kept.launched), ['/tools/claude', ...hookWords(f), '--resume', NOW,
    '--dangerously-skip-permissions', '--model', 'opus', '--effort', 'medium']);
  assert.equal('optionCarry' in kept.start, false);
});

test('a permission already in the restore command is never replaced or widened', () => {
  const f = fixture(FORKED);
  const {launched, start} = f.restore(rottieClaude('--permission-mode', 'plan'));
  const words = commandWords(launched);
  assert.equal(words.includes('bypassPermissions'), false);
  assert.equal(words.filter(w => w === '--permission-mode').length, 1);
  assert.equal('optionCarry' in start, false);
});

test('an ambiguous or unreadable original adds nothing, is marked, and the role still opens', () => {
  for (const [original, reason] of [
    ['claude --mystery --dangerously-skip-permissions --model opus --effort medium', 'original-ambiguous'],
    ['claude --model opus --effort medium --permission-mode nonsense', 'original-ambiguous'],
    ['claude --model opus --effort medium --permission-mode plan --permission-mode auto', 'original-ambiguous'],
  ]) {
    const f = fixture(original);
    const {launched, start} = f.restore(rottieClaude());
    assert.deepEqual(commandWords(launched), ['/tools/claude', ...hookWords(f), '--resume', NOW,
      '--model', 'opus', '--effort', 'medium'], original);
    assert.equal(start.optionCarry, 'skipped');
    assert.equal(start.optionCarryReason, reason);
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0], /잇지 못했다/);
  }
  // 셸 결합이 든 시작 명령은 낱말로 읽지 못한다.
  const direct = recoveryLaunch({command: rottieClaude(), start: {cmd: 'claude --model opus; true'}});
  assert.deepEqual(direct.extra, {optionCarry: 'skipped', optionCarryReason: 'original-unreadable'});
  assert.equal(direct.launch, rottieClaude());
});

test('a permission word inside an option value or after -- is not an option', () => {
  for (const original of [
    'claude --append-system-prompt --dangerously-skip-permissions --model opus --effort medium',
    "claude --model opus --effort medium -- 'run with --dangerously-skip-permissions'",
    'claude --model opus --effort medium -- --dangerously-skip-permissions',
  ]) {
    const read = readCarryOptions(original);
    assert.equal(read.ok, true, original);
    assert.deepEqual(read.items, [], original);
  }
});

// 보충의 기준은 복원 대상 세대(바로 앞 start) 하나다. 그 세대에 없는 값을 더 옛 세대에서 찾아 되살리지 않는다.
test('a generation without the option is the answer: nothing older is brought back', () => {
  const f = fixture(FORKED);
  f.entries[0].rottieTerminalId = 'first';
  f.entries.push({...f.entries[0], rottieTerminalId: 'old', panePid: '21', restoredFrom: 'first',
    cmd: `'/tools/claude' '--resume' '${NOW}' '--model' 'opus' '--effort' 'medium'`});
  const {launched, start} = f.restore(rottieClaude());
  assert.deepEqual(commandWords(launched), ['/tools/claude', ...hookWords(f), '--resume', NOW,
    '--model', 'opus', '--effort', 'medium']);
  assert.equal('optionCarry' in start, false);
  assert.deepEqual(f.warnings, []);
});

test('a changed profile stays the boundary on the next recovery', () => {
  const original = 'codex --model fixture-model -p previous -c approval_policy=never';
  for (const second of [rottieCodex('-p', 'current'), rottieCodex()]) {
    const f = fixture(original);
    const first = f.restore(rottieCodex('-p', 'current'));
    assert.equal(first.start.optionCarryReason, 'profile-differs');
    const next = f.restore(second, first.receipt.terminalId);
    const words = commandWords(next.launched);
    assert.equal(words.some(word => word.includes('approval_policy')), false, second);
    assert.equal(words.includes('previous'), false, second);
    // 바로 앞 세대가 쓰던 프로필은 그 세대의 값이므로 빠졌으면 잇는다.
    assert.equal(words.filter(word => word === 'current').length, 1, second);
  }
});

test('a generation that narrowed claude permissions is not followed by an older bypass', () => {
  const f = fixture('claude --model opus --effort medium --permission-mode bypassPermissions');
  const first = f.restore(rottieClaude('--restricted'));
  assert.equal(commandWords(first.launched).includes('bypassPermissions'), false);
  const next = f.restore(rottieClaude(), first.receipt.terminalId);
  assert.equal(commandWords(next.launched).some(word => /permission/.test(word)), false);
  assert.equal('optionCarry' in next.start, false);
});

// 바로 앞 세대가 권한을 좁히는 옵션과 넓히는 옵션을 함께 쓰고 있었는데 복원 명령에 좁히는 쪽이 없으면,
// 넓히는 쪽만 이으면 그 세대보다 넓게 뜬다. 카단은 좁히는 옵션을 잇지 않으므로 이 경우 아무것도 더하지 않는다.
test('a grant is not carried without the restriction it ran with', () => {
  for (const [original, command] of [
    ['claude --model opus --effort medium --disallowedTools Bash --permission-mode bypassPermissions', rottieClaude()],
    ['claude --model opus --effort medium --restricted --dangerously-skip-permissions', rottieClaude()],
    ['codex --model fixture-model -s read-only -c approval_policy=never', rottieCodex()],
    ['codex --model fixture-model --ask-for-approval on-request -c sandbox_mode=danger-full-access', rottieCodex()],
  ]) {
    const f = fixture(original);
    const {launched, start} = f.restore(command);
    const words = commandWords(launched);
    assert.equal(words.some(word => /permission|approval_policy|sandbox_mode/.test(word)), false, original);
    assert.equal(start.optionCarryReason, 'restriction-lost', original);
    assert.equal(f.warnings.length, 1);
  }
  // 복원 명령이 좁히는 옵션을 갖고 있으면(Rottie가 옮겼으면) 전과 같다: 그 묶음은 이미 있고, 나머지만 잇는다.
  const kept = fixture('codex --model fixture-model -s read-only -c approval_policy=never')
    .restore(rottieCodex('-s', 'read-only'));
  assert.deepEqual(commandWords(kept.launched).slice(-2), ['-c', 'approval_policy=never']);
  assert.deepEqual(kept.start.optionCarryKeys, ['c:approval_policy']);
});

test('an unchanged profile keeps its own recorded settings across recoveries', () => {
  const f = fixture('codex --model fixture-model -p previous -c approval_policy=never');
  const first = f.restore(rottieCodex('-p', 'previous'));
  assert.deepEqual(commandWords(first.launched).slice(-2), ['-c', 'approval_policy=never']);
  const next = f.restore(rottieCodex('-p', 'previous'), first.receipt.terminalId);
  assert.equal(next.launched, first.launched);
  // Rottie가 프로필까지 잃은 다음 복원에서도 바로 앞 세대의 값만 그대로 잇는다.
  const bare = f.restore(rottieCodex(), next.receipt.terminalId);
  assert.deepEqual(commandWords(bare.launched).slice(-4), ['-p', 'previous', '-c', 'approval_policy=never']);
});

test('the next recovery generation keeps one hook and the same permission', () => {
  const f = fixture(FORKED);
  const first = f.restore(rottieClaude());
  const second = f.restore(rottieClaude(), first.receipt.terminalId);
  assert.deepEqual(commandWords(second.launched), commandWords(first.launched));
  assert.equal(second.start.optionCarry, 'added');
  // Rottie가 권한 낱말을 옮겨 준 다음 세대에서는 더하지 않는다.
  const third = f.restore(rottieClaude('--permission-mode', 'bypassPermissions'), second.receipt.terminalId);
  assert.equal(commandWords(third.launched).filter(w => w === '--permission-mode').length, 1);
  assert.equal(commandWords(third.launched).filter(w => w === '--settings').length, 1);
  assert.equal('optionCarry' in third.start, false);
});

test('a later restart can rebuild the recorded command and keeps what was carried', () => {
  const NEXT = '33333333-3333-4333-8333-333333333333';
  const settings = {runners: {
    claude: {spawn: 'claude --model {model}', resume: 'claude --model {model} --resume {conversation}'},
    codex: {spawn: 'codex --model {model}', resume: 'codex --model {model} resume {conversation}'},
  }};
  const f = fixture(FORKED);
  const claude = f.restore(rottieClaude()).start.cmd;
  assert.deepEqual(commandWords(rebuildResumeCommand(settings, 'claude', claude, NEXT)),
    ['/tools/claude', ...hookWords(f), '--model', 'opus', '--effort', 'medium',
      '--permission-mode', 'bypassPermissions', '--resume', NEXT]);
  const codex = fixture('codex -p fixture-profile --model fixture-model -c model_reasoning_effort="high"')
    .restore(rottieCodex()).start.cmd;
  assert.deepEqual(commandWords(rebuildResumeCommand(settings, 'codex', codex, NEXT)),
    ['/tools/codex', '--model', 'fixture-model', '-p', 'fixture-profile', '-c', 'model_reasoning_effort=high',
      'resume', NEXT]);
});

test('wrapper executable and the inline value spelling are carried with the same value', () => {
  const f = fixture('/tools/kadan-claude --model opus --effort medium --permission-mode=acceptEdits');
  const {launched, start} = f.restore(rottieClaude());
  assert.deepEqual(commandWords(launched).slice(-2), ['--permission-mode', 'acceptEdits']);
  assert.deepEqual(start.optionCarryKeys, ['permission-mode']);
});

test('without a settings file nothing but the carried option changes', () => {
  const f = fixture(FORKED, {settings: false});
  const {launched} = f.restore(rottieClaude());
  assert.equal(launched, `${rottieClaude()} '--permission-mode' 'bypassPermissions'`);
  assert.equal(fixture('claude --model opus --effort medium', {settings: false}).restore(rottieClaude()).launched,
    rottieClaude());
});

test('codex profile and settings are carried per key and never overwritten', () => {
  const original = 'codex -p fixture-profile --model "fixture-model" -c model_reasoning_effort="high"'
    + ' --config approval_policy=never --no-alt-screen';
  const f = fixture(original);
  const all = f.restore(rottieCodex());
  assert.equal(all.launched, `${rottieCodex()} '-p' 'fixture-profile' '-c' 'model_reasoning_effort=high'`
    + " '--config' 'approval_policy=never'");
  assert.deepEqual(all.start.optionCarryKeys, ['profile', 'c:model_reasoning_effort', 'c:approval_policy']);
  assert.equal(all.launched.includes('--settings'), false);
  assert.deepEqual(launchIdentityOf(all.start.cmd), {ok: true, harness: 'codex', model: 'fixture-model'});
  assert.deepEqual(commandWords(all.start.cmd).slice(0, 3), ['/tools/codex', 'resume', NOW]);

  const partial = fixture(original).restore(
    rottieCodex('-c', 'model_reasoning_effort=low', '--profile', 'fixture-profile'));
  const words = commandWords(partial.launched);
  assert.equal(words.includes('model_reasoning_effort=high'), false);
  assert.equal(words.filter(word => word === 'fixture-profile').length, 1);
  assert.deepEqual(words.slice(-2), ['--config', 'approval_policy=never']);
  assert.deepEqual(partial.start.optionCarryKeys, ['c:approval_policy']);

  const none = fixture('codex --model fixture-model --no-alt-screen').restore(rottieCodex());
  assert.equal(none.launched, rottieCodex());
  assert.equal('optionCarry' in none.start, false);
});

test('codex settings in an unsafe or unknown position are not carried', () => {
  for (const original of ['codex --mystery -p fixture-profile --model fixture-model',
    'codex --model fixture-model -c not-a-setting', 'codex --model fixture-model -p one -p two']) {
    const f = fixture(original);
    const {launched, start} = f.restore(rottieCodex());
    assert.equal(launched, rottieCodex(), original);
    assert.equal(start.optionCarryReason, 'original-ambiguous', original);
  }
});

// 복원 명령에 이미 있는 값은 어떤 표기든 "있음"이다. 옛 값을 뒤에 덧붙이면 나중 값이 이겨 권한이 넓어진다.
const WRITTEN = {
  spaced: (flag, value) => [flag, value],
  attached: (flag, value) => [`${flag}${value}`],
  equals: (flag, value) => [`${flag}=${value}`],
};

test('an approval or sandbox setting already in the restore command is kept in every spelling', () => {
  for (const [key, old, kept] of [
    ['approval_policy', 'never', '"on-request"'],
    ['sandbox_mode', 'danger-full-access', '"read-only"'],
  ]) {
    for (const [spelling, write] of Object.entries(WRITTEN)) {
      for (const flag of spelling === 'attached' ? ['-c'] : ['-c', '--config']) {
        const f = fixture(`codex --model fixture-model -c ${key}=${old}`);
        const command = rottieCodex(...write(flag, `${key}=${kept}`));
        const {launched, start} = f.restore(command);
        assert.equal(launched, command, `${flag} ${spelling} ${key}`);
        assert.equal('optionCarry' in start, false, `${flag} ${spelling} ${key}`);
      }
    }
  }
});

test('a profile already in the restore command is kept in every spelling', () => {
  for (const [spelling, write] of Object.entries(WRITTEN)) {
    for (const flag of spelling === 'attached' ? ['-p'] : ['-p', '--profile']) {
      const f = fixture('codex -p previous --model fixture-model');
      const command = rottieCodex(...write(flag, 'current'));
      const {launched, start} = f.restore(command);
      assert.equal(launched, command, `${flag} ${spelling}`);
      assert.equal('optionCarry' in start, false, `${flag} ${spelling}`);
    }
  }
});

test('attached and equals spellings in the original start are read as the same option', () => {
  const original = "codex -pfixture-profile --model fixture-model '-cmodel_reasoning_effort=\"high\"'"
    + ' --config=approval_policy=never';
  const f = fixture(original);
  const {launched, start} = f.restore(rottieCodex());
  // 값은 그대로, 표기는 띄어 쓴 꼴로 적는다 — 기록된 명령을 카단의 다른 판독이 읽을 수 있어야 한다.
  assert.deepEqual(commandWords(launched).slice(5), ['-p', 'fixture-profile', '-c', 'model_reasoning_effort="high"',
    '--config', 'approval_policy=never']);
  assert.deepEqual(start.optionCarryKeys, ['profile', 'c:model_reasoning_effort', 'c:approval_policy']);
  assert.deepEqual(parseRestoreCommand(start.cmd).options.slice(-6), commandWords(launched).slice(5));
  assert.deepEqual(conversationOf(start.cmd), {conversationMode: 'resume', conversationRef: NOW});
  assert.deepEqual(launchIdentityOf(start.cmd), {ok: true, harness: 'codex', model: 'fixture-model'});
  // 같은 원본이라도 복원 명령이 그 키를 다른 표기로 이미 갖고 있으면 더하지 않는다.
  const kept = fixture(original).restore(rottieCodex('-c=approval_policy="on-request"', '--profile=fixture-profile'));
  assert.deepEqual(commandWords(kept.launched).slice(-2), ['-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(kept.start.optionCarryKeys, ['c:model_reasoning_effort']);
});

test('a dedicated option or a wider or narrower key for the same setting counts as present', () => {
  for (const [original, present] of [
    ['-c sandbox_mode=danger-full-access', ['--sandbox', 'read-only']],
    ['-c sandbox_mode=danger-full-access', ['-sread-only']],
    ['-c approval_policy=never', ['--ask-for-approval', 'on-request']],
    ['-c approval_policy=never', ['-a=on-request']],
    ['-c sandbox_workspace_write.network_access=true', ['-c', 'sandbox_workspace_write={network_access=false}']],
    ["-c 'sandbox_workspace_write={network_access=true}'", ['-c', 'sandbox_workspace_write.network_access=false']],
    ['-c sandbox_workspace_write.network_access=true', ['-c', 'sandbox_mode="read-only"']],
    ['-c features.fixture=true', ['--disable', 'fixture']],
    ['-c model=other-model', []],
  ]) {
    const f = fixture(`codex --model fixture-model ${original}`);
    const command = rottieCodex(...present);
    const {launched, start} = f.restore(command);
    assert.equal(launched, command, `${original} | ${present.join(' ')}`);
    assert.equal('optionCarry' in start, false, `${original} | ${present.join(' ')}`);
  }
});

test('a different profile in the restore command gets no old settings layered on top', () => {
  const original = 'codex -p previous --model fixture-model -c sandbox_mode=danger-full-access -c approval_policy=never';
  for (const present of [['-p', 'current'], ['-pcurrent'], ['--profile=current'], ['-c', 'profile="current"']]) {
    const f = fixture(original);
    const command = rottieCodex(...present);
    const {launched, start} = f.restore(command);
    assert.equal(launched, command, present.join(' '));
    assert.equal(start.optionCarryReason, 'profile-differs', present.join(' '));
    assert.equal(f.warnings.length, 1);
  }
  // 원본에 프로필이 없었는데 복원 명령에 생긴 경우도 같다.
  const none = fixture('codex --model fixture-model -c approval_policy=never').restore(rottieCodex('-p', 'current'));
  assert.equal(none.launched, rottieCodex('-p', 'current'));
  assert.equal(none.start.optionCarryReason, 'profile-differs');
  // 같은 프로필이면 그 위에 빠진 설정 값만 잇는다.
  const same = fixture(original).restore(rottieCodex('--profile', 'previous'));
  assert.deepEqual(commandWords(same.launched).slice(-4), ['-c', 'sandbox_mode=danger-full-access', '-c', 'approval_policy=never']);
});

test('a restore command that already narrows what claude may do gets no permission added', () => {
  for (const present of [['--restricted'], ['--safe-mode'], ['--bare'], ['--tools', 'default'],
    ['--disallowedTools', 'Bash'], ['--allowed-tools=Read'], ['--permission-prompts', 'none']]) {
    const f = fixture(FORKED);
    const {launched, start} = f.restore(rottieClaude(...present));
    assert.equal(commandWords(launched).includes('bypassPermissions'), false, present.join(' '));
    assert.equal('optionCarry' in start, false, present.join(' '));
  }
});

test('a repeated setting key in the original is carried in its written order', () => {
  const f = fixture('codex --model fixture-model -c fixture_key=1 -c fixture_key=2');
  const {launched, start} = f.restore(rottieCodex());
  assert.deepEqual(commandWords(launched).slice(-4), ['-c', 'fixture_key=1', '-c', 'fixture_key=2']);
  assert.deepEqual(start.optionCarryKeys, ['c:fixture_key', 'c:fixture_key']);
});

test('one unknown or unparsable option anywhere means nothing is added', () => {
  const codexOriginal = 'codex -p fixture-profile --model fixture-model -c approval_policy=never';
  for (const extra of [['--mystery'], ['--mystery=1'], ['-x'], ['-xc', 'approval_policy=never'], ['--search=1'],
    ['-i', 'picture.png'], ['-c'], ['--config']]) {
    const f = fixture(codexOriginal);
    const command = `${rottieCodex()} ${extra.map(w => `'${w}'`).join(' ')}`;
    const {launched, start} = f.restore(command);
    assert.equal(launched, command, extra.join(' '));
    assert.equal(start.optionCarry, 'skipped', extra.join(' '));
    assert.equal(start.optionCarryReason, 'command-ambiguous', extra.join(' '));
    assert.equal(f.warnings.length, 1);
  }
  for (const original of ['codex --model fixture-model -c approval_policy=never --mystery',
    'codex --mystery=1 --model fixture-model -p fixture-profile', 'codex --model fixture-model -xp fixture-profile',
    'codex --model fixture-model -p fixture-profile -i picture.png']) {
    const f = fixture(original);
    const {launched, start} = f.restore(rottieCodex());
    assert.equal(launched, rottieCodex(), original);
    assert.equal(start.optionCarryReason, 'original-ambiguous', original);
  }
  const claudeOriginal = 'claude --model opus --effort medium --permission-mode bypassPermissions';
  for (const extra of [['--mystery'], ['-nlabel'], ['--dangerously-skip-permissions=false']]) {
    const f = fixture(claudeOriginal);
    const command = `${rottieClaude()} ${extra.map(w => `'${w}'`).join(' ')}`;
    const {launched, start} = f.restore(command);
    assert.equal(commandWords(launched).includes('bypassPermissions'), false, extra.join(' '));
    assert.equal(start.optionCarryReason, 'command-ambiguous', extra.join(' '));
  }
  for (const original of ['claude --model opus --effort medium --dangerously-skip-permissions --mystery',
    'claude --mystery --model opus --effort medium --permission-mode bypassPermissions']) {
    const f = fixture(original);
    const {launched, start} = f.restore(rottieClaude());
    assert.equal(commandWords(launched).some(w => /permission/.test(w)), false, original);
    assert.equal(start.optionCarryReason, 'original-ambiguous', original);
  }
});

test('runners outside the carry rules and live-pane reuse are untouched', () => {
  const f = fixture('agent');
  const {launched, start} = f.restore('agent --resume exact');
  assert.equal(launched, 'agent --resume exact');
  assert.equal('optionCarry' in start, false);
  assert.deepEqual(f.warnings, []);
});

test('복원: 세션을 만들 때 그 세대의 프로필을 넘기고, 자유 세션(solo)에는 Stop 훅을 붙이지 않는다', () => {
  const lead = fixture('claude --model opus --effort medium');
  lead.restore(rottieClaude());
  assert.equal(lead.created.at(-1).roleProfile, 'conductor');
  assert.ok(commandWords(lead.created.at(-1).cmd).includes('--settings'), '대조: 감독 복원에는 붙는다');
  const solo = fixture('claude --model opus --effort medium');
  solo.entries[0].roleProfile = 'solo';
  const {launched, start} = solo.restore(rottieClaude());
  assert.equal(solo.created.at(-1).roleProfile, 'solo');
  assert.equal(commandWords(launched).includes('--settings'), false);
  assert.equal(start.roleProfile, 'solo');
});

// TODO-1035: Rottie는 프로세스 인자로 명령을 다시 만들어, 셸이 환경으로 옮긴 앞붙임(이름=값)이 빠져 있다.
// 값에는 토큰이 들 수 있으므로 단언 실패 글에는 사례 이름만 적는다.
const envCase = (original, command) => {
  const f = fixture(original), out = f.restore(command);
  return {...out, f, words: commandWords(out.launched)};
};

test('앞붙임 환경 변수: 원본 시작 명령의 것을 복원 명령 맨 앞에 값만 인용해 잇는다', () => {
  const options = '--model opus --effort medium';
  for (const [name, prefix, want] of [
    ['하나', 'KT_VALUE=/a', ['KT_VALUE=/a']],
    ['여럿·공백·한글', "KT_VALUE=/a KT_DIR='/a b/한글'", ['KT_VALUE=/a', 'KT_DIR=/a b/한글']],
    ['작은따옴표', 'KT_VALUE="it' + "'" + 's"', ["KT_VALUE=it's"]],
    ['빈 값', "KT_VALUE=''", ['KT_VALUE=']],
    ['등호로 시작', "KT_VALUE='=x' KT_DIR='a:=x'", ['KT_VALUE==x', 'KT_DIR=a:=x']],
  ]) {
    const {launched, words, start, f} = envCase(prefix + ' claude --dangerously-skip-permissions ' + options, rottieClaude());
    const same = JSON.stringify(words) === JSON.stringify([...want, '/tools/claude', ...hookWords(f), '--resume', NOW,
      '--model', 'opus', '--effort', 'medium', '--dangerously-skip-permissions']);
    assert.ok(same, name);
    assert.ok(want.every(word => launched.includes(word.slice(0, word.indexOf('=') + 1) + "'")), name + ': 값만 인용한다');
    assert.equal(start.harness, 'claude', name + ': 시작 기록의 실행기');
    assert.equal(start.model, 'opus', name);
    assert.deepEqual(start.optionCarryKeys, ['skip-permissions'], name);
    assert.deepEqual(f.warnings, [], name);
  }
});

test('앞붙임 환경 변수: 이을 옵션이 없거나 이미 있는 길·codex에서도 잇는다', () => {
  const plain = envCase('KT_VALUE=/a claude --model opus --effort medium', rottieClaude());
  assert.equal(plain.words[0], 'KT_VALUE=/a');
  assert.equal('optionCarry' in plain.start, false);
  const kept = envCase('KT_VALUE=/a claude --permission-mode plan --model opus --effort medium',
    rottieClaude('--permission-mode', 'plan'));
  assert.equal(kept.words[0], 'KT_VALUE=/a');
  const skipped = envCase('KT_VALUE=/a claude --mystery --model opus --effort medium', rottieClaude());
  assert.equal(skipped.words[0], 'KT_VALUE=/a');
  assert.equal(skipped.start.optionCarryReason, 'original-ambiguous');
  const codex = envCase("KT_VALUE=/a codex -p lite --model fixture-model -c 'k=\"v\"'", rottieCodex());
  assert.deepEqual(codex.words.slice(0, 4), ['KT_VALUE=/a', '/tools/codex', 'resume', NOW]);
  assert.deepEqual(codex.start.optionCarryKeys, ['profile', 'c:k']);
  assert.equal(codex.start.harness, 'codex');
});

test('앞붙임 환경 변수: 복원 명령에 이미 있는 이름은 바꾸지 않고, 원본에 없는 변수는 만들지 않는다', () => {
  process.env.KT_OTHER = '/from-env';
  try {
    const {words} = envCase('KT_VALUE=/a KT_DIR=/d claude --model opus --effort medium',
      "KT_VALUE='/b' " + rottieClaude());
    assert.deepEqual(words.slice(0, 3), ['KT_DIR=/d', 'KT_VALUE=/b', '/tools/claude']);
    const none = envCase('claude --model opus --effort medium', rottieClaude());
    assert.equal(none.words[0], '/tools/claude');
  } finally { delete process.env.KT_OTHER; }
});

test('앞붙임 환경 변수: 셸이 푸는 글자·읽지 못하는 꼴은 잇지 않고 값을 드러내지 않는다', () => {
  const command = rottieClaude(), tail = ' claude --model opus --effort medium';
  for (const [name, prefix] of [['달러', 'KT_VALUE=$KTSECRET'], ['따옴표 안 달러', "KT_VALUE='$KTSECRET'"],
    ['백틱', "KT_VALUE='`KTSECRET`'"], ['명령 치환', 'KT_VALUE=$(KTSECRET)'], ['줄바꿈', "KT_VALUE='KTSECRET\nb'"],
    ['역슬래시', 'KT_VALUE=KTSECRET\\ b'], ['따옴표 짝', "KT_VALUE='KTSECRET"]]) {
    const warnings = [];
    const {launch, extra} = recoveryLaunch({command, start: {cmd: prefix + tail}, warn: message => warnings.push(message)});
    assert.equal(launch, command, name);
    assert.equal(extra.optionCarry, 'skipped', name);
    assert.equal(warnings.length, 1, name);
    assert.equal(JSON.stringify([warnings, extra]).includes('KTSECRET'), false, name);
  }
  // 앞붙임으로 떼지 못한 깨진 꼴도 알린다. 옵션 잇기가 원본을 읽지 않는 길(권한이 이미 있는 claude, 옵션을 잇지 않는 실행기)도 같다.
  for (const [name, prefix] of [['닫히지 않은 따옴표', "KT_VALUE='KTSECRET"],
    ['큰따옴표 안 이스케이프', 'KT_VALUE="KTSECRET\\"b"'], ['앞 공백', "  KT_VALUE='KTSECRET"]]) {
    for (const restored of [rottieClaude('--dangerously-skip-permissions'), rottieClaude('--permission-mode', 'plan'),
      `/tools/agy --conversation ${NOW} --model fixture-model`]) {
      const warnings = [], label = `${name} · ${commandWords(restored)[0]}`;
      const {launch, extra} = recoveryLaunch({command: restored, start: {cmd: prefix + tail},
        warn: message => warnings.push(message)});
      assert.equal(launch, restored, label);
      assert.deepEqual(extra, {optionCarry: 'skipped', optionCarryReason: 'quote-failed'}, label);
      assert.equal(warnings.length, 1, label);
      assert.equal(JSON.stringify([warnings, extra]).includes('KTSECRET'), false, label);
    }
  }
  // 이름이 변수 이름이 아니거나 이름째 따옴표에 싸인 낱말은 셸도 환경 변수로 읽지 않는다.
  for (const prefix of ['1BAD=a', '-X=1', "'KT_VALUE=/a'"]) {
    assert.equal(recoveryLaunch({command, start: {cmd: prefix + tail}}).launch, command, prefix);
  }
});
