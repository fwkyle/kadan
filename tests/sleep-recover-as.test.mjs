// Why: `--as`로 고른 모델로 띄운 역할을 재우다 기록에 실패하면, 안내한 복구 명령이 `--cmd` 꼴이라 그대로 치면 직접 고른 표시가 사라져
// 다음 카드 발령이 막혔다(KDN-TODO-040). 안내한 명령을 실제로 쳐서 같은 대화와 `--as` 칸이 이어지는지 본다.
// 실물 CLI + 격리 tmux 소켓(-L). 실행기는 잠자는 가짜 스크립트이고 모델 이름은 모두 가짜다. 옛 `--cmd` 복구 문구는 role-sleep-review.test.mjs가 고정한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {commandWords, inspectCardSendIdentity} from '../src/ai-identity.mjs';
import {sleepDeps, sleepOne} from '../src/commands/sleep.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {inspectDispatchRunnerGuard} from '../src/dispatch-runner-guard.mjs';
import {readLedger} from '../src/ledger.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {asHome, asSettings} from './helpers/start-as-fixture.mjs';

delete process.env.KADAN_ROLE;
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const ID = '0197aaaa-1111-4222-8333-444455556666', OTHER = '0197bbbb-1111-4222-8333-444455556666';
const CARRY = ['launchSource', 'overrideKind', 'runnerChoice', 'settingsRevision', 'settingsCmd', 'overrideReason', 'reviewFor', 'roleProfile'];

function rig(t, name, settings = asSettings()) {
  const home = asHome(settings, 'kadan-recover-as-'), bin = path.join(home, 'bin');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-recover-as-repo-')));
  fs.mkdirSync(bin);
  for (const runner of ['agy', 'claude', 'codex', 'omo']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexec sleep 60\n', {mode: 0o755});
  fs.writeFileSync(path.join(bin, 'kadan'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, {mode: 0o755});
  const socket = `kadan-ra-${name}-${process.pid}-${Date.now()}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE']) delete env[key];
  t.after(() => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  });
  const shell = (line, by) => spawnSync('/bin/sh', ['-c', line], {env: by ? {...env, KADAN_ROLE: by} : env, cwd: repo, encoding: 'utf8', timeout: 20_000});
  const ok = (line, by) => { const r = shell(line, by); assert.equal(r.status, 0, `${line}: ${r.stderr}`); return r; };
  const last = role => readLedger(home).findLast(e => e.kind === 'start' && e.role === role && e.cmd);
  // 세션은 껐는데 잠재움 줄을 못 쓴 상황: 기록 직전부터 바닥 이름 읽기가 실패한다(role-sleep-review.test.mjs와 같은 주입).
  const recoverOf = role => {
    const start = last(role), session = start.session;
    let gone = false;
    const floor = {alive: s => !gone && s === session, pid: () => start.panePid, read: () => '›', assertHumanIdle() {},
      list: () => (gone ? [] : [{session, pid: start.panePid, alive: true}]),
      stop: () => { gone = true; spawnSync('tmux', ['-L', socket, 'kill-session', '-t', `=${session}`], {env}); },
      get name() { if (gone) throw new Error('기록 단계 실패 주입'); return 'tmux'; }};
    const deps = {...sleepDeps(home, floor), stored: () => true, confirmIdle() {}, hierarchy: () => null,
      lookup: () => ({conversation: ID, conversationStart: startDigest(start)}), selfStop: {isSelf: () => false}};
    const failed = sleepOne({home, role, floor, deps, log() {}, warn() {}});
    assert.equal(failed.code, 'record-failed', failed.message);
    assert.ok(failed.message.includes(failed.details.recover), '사람용 줄의 명령도 같다');
    return failed.details.recover;
  };
  const guard = role => {
    const entry = last(role), entries = readLedger(home);
    const identity = inspectCardSendIdentity({entries, session: entry.session, currentPid: entry.panePid});
    assert.equal(identity.ok, true, identity.message);
    return inspectDispatchRunnerGuard({home, role, session: entry.session, profile: entry.roleProfile, identity});
  };
  return {home, shell, ok, last, recoverOf, guard};
}
const cells = entry => Object.fromEntries(CARRY.filter(key => key in entry).map(key => [key, entry[key]]));

for (const [name, spec, extra] of [
  ['codex', 'codex:gpt-t-astra:high', ''],
  ['claude', 'claude:claude-t-fable:high', "--reason '오늘만'"],
  ['agy', 'agy:gem-t-high', "--reason '강도 없음'"], // 강도를 받지 않는 실행기
]) {
  test(`040: --as ${name} 역할의 복구 명령을 그대로 치면 같은 대화가 열리고 직접 고른 표시가 남는다`, {skip: !hasTmux}, t => {
    const r = rig(t, name);
    r.ok(`kadan start w --hidden --no-prompt --profile worker --as ${spec} ${extra}`);
    const before = r.last('w'), recover = r.recoverOf('w');
    const words = commandWords(recover);
    assert.equal(words[words.indexOf('--as') + 1], spec);
    assert.ok(!words.includes('--cmd'), '실행 명령 전문을 싣지 않는다');
    // 감독이 치는 경우가 많다: 역할 세션에서도 그대로 통한다.
    r.ok(recover, '감독');
    const after = r.last('w');
    assert.notEqual(after.panePid, before.panePid);
    assert.deepEqual([conversationOf(after.cmd).conversationMode, conversationOf(after.cmd).conversationRef], ['resume', ID]);
    assert.deepEqual(cells(after), {...cells(before), overrideReason: before.overrideReason ?? '잠재움 기록 실패 복구'});
    assert.deepEqual([r.guard('w').result, r.guard('w').code], ['warn', 'as-choice'], '복구 뒤에도 카드 발령이 통과한다');
  });
}

test('040: --as 검수자는 작업자가 꺼져 있어도 복구되고 검수 대상이 이어진다', {skip: !hasTmux}, t => {
  const r = rig(t, 'rev');
  r.ok('kadan start w --hidden --no-prompt --profile worker');
  r.ok('kadan start v --hidden --no-prompt --profile reviewer --for w --as codex:gpt-t-astra:high');
  const before = r.last('v');
  assert.equal(before.reviewFor.role ?? before.reviewFor.worker ?? 'w', 'w');
  const recover = r.recoverOf('v');
  r.ok('kadan stop w');
  r.ok(recover);
  assert.deepEqual(r.last('v').reviewFor, before.reviewFor);
  assert.equal(r.last('v').overrideKind, 'as');
  assert.equal(conversationOf(r.last('v').cmd).conversationRef, ID);
});

test('040: start --resume은 직전에 같은 값의 --as로 뜬 역할만 받고, 아니면 세션을 만들기 전에 거절한다', {skip: !hasTmux}, t => {
  const settings = asSettings(), r = rig(t, 'deny', settings);
  const AS = '--profile worker --as claude:claude-t-fable:high', opts = '--hidden --no-prompt';
  r.ok(`kadan start w ${opts} ${AS}`);
  r.ok(`kadan start s ${opts} --profile worker`);
  const line = `kadan start w ${opts} ${AS} --resume ${ID}`;
  const refused = (command, pattern, by) => {
    const before = readLedger(r.home).filter(e => e.kind === 'start').length, result = r.shell(command, by);
    assert.equal(result.status, 2, `${command}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern, command);
    assert.equal(readLedger(r.home).filter(e => e.kind === 'start').length, before);
  };
  refused(line, /--as는 역할을 새로 띄울 때만 쓴다/); // 살아 있는 역할
  for (const role of ['w', 's']) r.ok(`kadan stop ${role}`);
  refused(`kadan start w ${opts} --profile worker --resume ${ID}`, /--resume은 --as와 함께/);
  refused(`kadan start w ${opts} ${AS} --resume`, /--resume에는 대화 ID 하나/);
  refused(`kadan start w ${opts} ${AS} --resume '${ID};x'`, /대화 ID 형식이 안전하지 않다/);
  refused(`kadan start w ${opts} --profile worker --as claude:claude-t-opus:high --resume ${ID}`, /직전 시작 기록/); // 다른 모델
  refused(`kadan start w ${opts} --profile conductor --as claude:claude-t-fable:high --resume ${ID}`, /직전 시작 기록/); // 다른 프로필
  refused(`kadan start s ${opts} --profile worker --as claude:claude-t-sonnet:high --resume ${ID}`, /직전 시작 기록/); // 설정값으로 뜬 역할
  refused(`kadan start new ${opts} ${AS} --resume ${ID}`, /직전 시작 기록/); // 뜬 적 없는 역할
  refused(line, /역할 세션이 --as를 쓰려면 --reason/, '감독'); // 기존 거절 규칙은 그대로다
  refused(`kadan start v ${opts} --profile reviewer --as codex:gpt-t-astra:high`, /검수자는 --for <작업자>와 함께/);
  settings.blocked.push({model: 'claude-t-fable', reason: '그사이 차단'});
  fs.writeFileSync(path.join(r.home, 'runner-settings.json'), JSON.stringify(settings));
  refused(line, /그사이 차단/);
  settings.blocked.pop();
  fs.writeFileSync(path.join(r.home, 'runner-settings.json'), JSON.stringify(settings));
  r.ok(line);
  assert.equal(conversationOf(r.last('w').cmd).conversationRef, ID);
  // 이미 이어 연 세대도 같은 방식으로 다시 잇는다(꼬리가 겹치지 않는다).
  r.ok('kadan stop w');
  r.ok(line.replace(ID, OTHER));
  assert.equal(conversationOf(r.last('w').cmd).conversationRef, OTHER);
});

test('040: 처음 띄울 때 없던 설정 명령은 복구 기록에 활성 프리셋 값으로 끼어들지 않는다', {skip: !hasTmux}, t => {
  const settings = asSettings(), r = rig(t, 'cmd', settings), {worker} = settings.presets.B.roles;
  const save = () => fs.writeFileSync(path.join(r.home, 'runner-settings.json'), JSON.stringify(settings));
  delete settings.presets.B.roles.worker; save();
  r.ok('kadan start w --hidden --no-prompt --profile worker --as codex:gpt-t-astra:high');
  const before = r.last('w');
  assert.equal('settingsCmd' in before, false);
  const recover = r.recoverOf('w');
  settings.presets.B.roles.worker = worker; save();
  r.ok(recover);
  assert.deepEqual(cells(r.last('w')), {...cells(before), overrideReason: '잠재움 기록 실패 복구'});
});
