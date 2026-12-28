// Why: 완료 검사 'git pushed'가 git에 SSH_AUTH_SOCK을 넘기지 않아, 암호 걸린 키를 ssh-agent에 올려 쓰는 사람은
// push가 끝났어도 '실행 실패'로 나왔다. 이 시험이 띄운 전용 ssh-agent만 쓰고, 물려받은 에이전트와 외부 원격에는 닿지 않는다.
// 소켓 값이 시험 출력에 남지 않게 환경 객체를 통째로 견주지 않고 이름과 참·거짓만 견준다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {stopChild} from './helpers/child-cleanup.mjs';
import * as cc from '../src/completion-checks.mjs';

const tmp = prefix => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const git = (cwd, ...args) => {
  const ran = spawnSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
    {cwd, encoding: 'utf8'});
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trim();
};
const BASE_KEYS = ['GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'HOME', 'PATH'];
const hasTools = ['ssh-agent', 'ssh-add', 'ssh-keygen'].every(name =>
  spawnSync('/bin/sh', ['-c', `command -v ${name}`]).status === 0);

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  const put = entries => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };
  put(values);
  const back = () => put(saved);
  let out;
  try { out = fn(); } catch (error) { back();throw error; }
  if (typeof out?.then === 'function') return out.finally(back);
  back();
  return out;
}

test('git 환경: SSH_AUTH_SOCK이 있을 때만 그 하나를 더 넘기고, 다른 인증 변수는 넘기지 않는다', () => {
  const others = {GIT_ASKPASS: '/fake/askpass', SSH_ASKPASS: '/fake/askpass', SSH_AGENT_PID: '1',
    GIT_SSH_COMMAND: 'fake'};
  const keysWith = sock => withEnv({...others, SSH_AUTH_SOCK: sock}, () => Object.keys(cc.gitEnv()).sort());
  assert.deepEqual(keysWith('/fake/agent.sock'), [...BASE_KEYS, 'SSH_AUTH_SOCK'].sort());
  assert.ok(withEnv({SSH_AUTH_SOCK: '/fake/agent.sock'}, () => cc.gitEnv().SSH_AUTH_SOCK === '/fake/agent.sock'));
  for (const none of [undefined, '']) assert.deepEqual(keysWith(none), BASE_KEYS);
});

// 원격은 가짜 ssh 명령(core.sshCommand)이다: 에이전트에 키가 있을 때만 로컬 저장소로 이어 주고, 없으면 ssh처럼 255로 끝난다.
test('git pushed: 암호 걸린 키가 ssh-agent에만 있어도 통과하고, 소켓 값은 결과에 남지 않는다',
  {skip: hasTools ? false : 'ssh-agent·ssh-add·ssh-keygen 없음'}, async t => {
    const dir = tmp('kadan-cc-agent-'), key = path.join(dir, 'key'), sock = path.join(dir, 'a.sock');
    const made = spawnSync('ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', 'test-passphrase', '-C', 'kadan-test-key', '-f', key]);
    assert.equal(made.status, 0);
    const agent = spawn('ssh-agent', ['-D', '-a', sock], {stdio: 'ignore'});
    t.after(() => stopChild(agent));
    for (let i = 0; i < 100 && !fs.existsSync(sock); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(fs.existsSync(sock), '전용 에이전트가 떴다');
    const askpass = path.join(dir, 'askpass');
    fs.writeFileSync(askpass, '#!/bin/sh\necho test-passphrase\n', {mode: 0o700});
    const added = spawnSync('ssh-add', ['-q', key], {stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8',
      env: {PATH: process.env.PATH, HOME: dir, SSH_AUTH_SOCK: sock, SSH_ASKPASS: askpass,
        SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0'}});
    assert.equal(added.status, 0, '키를 에이전트에 올렸다');

    const bare = path.join(dir, 'origin.git'), repo = path.join(dir, 'repo'), ssh = path.join(dir, 'fake-ssh');
    fs.mkdirSync(repo);
    git(dir, 'init', '-q', '--bare', bare);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    git(repo, 'add', 'a.txt');git(repo, 'commit', '-q', '-m', 'first');git(repo, 'push', '-q', bare, 'main');
    fs.writeFileSync(ssh, `#!/bin/sh
ssh-add -l 2>/dev/null | grep -q kadan-test-key || exit 255
for last; do :; done
exec /bin/sh -c "$last"
`, {mode: 0o755});
    git(repo, 'remote', 'add', 'origin', `ssh://fake.invalid${bare}`);
    git(repo, 'config', 'core.sshCommand', ssh);
    git(repo, 'config', 'ssh.variant', 'simple');

    const check = value => withEnv({SSH_AUTH_SOCK: value},
      () => cc.runChecks({repoPath: repo}, ['git pushed . main'], {}));
    const report = await check(sock);
    assert.deepEqual(report.results.map(r => [r.status, r.detail]), [['pass', '']]);
    const without = await check(undefined);
    assert.deepEqual(without.results.map(r => [r.status, r.detail]), [['fail', '실행 실패']], '에이전트가 없으면 지금처럼 실패');
    for (const one of [report, without]) {
      assert.ok(!`${JSON.stringify(one)}${cc.formatReport(one)}`.includes(sock), '소켓 값이 결과 문구에 없다');
    }
  });
