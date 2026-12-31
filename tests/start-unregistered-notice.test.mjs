// 사람이 상위 없이 띄운 역할이 관계표에 오르지 않으면 `kadan start`가 한 줄로 알리는지(KDN-TODO-1129).
// 격리 홈과 격리 tmux 소켓만 쓴다. 등록 규칙 자체는 바뀌지 않는다(tests/hierarchy-register.test.mjs).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger} from '../src/ledger.mjs';
import * as register from '../src/hierarchy-register.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const NOTICE = /관계표에 올리지 않았습니다/;

function table(rows = {boss: '@user'}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-unregistered-'));
  const file = path.join(home, 'parents.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  return {home, file, entries: [{kind: 'hierarchy-loaded', path: file}]};
}

test('안내는 사람이 띄웠고 관계표에 없는 조직 역할에만 나온다', () => {
  const {entries, file} = table();
  const notice = extra => register.unregisteredStartNotice({role: 'lead', creator: '사람', cmd: 'codex', entries, ...extra});
  assert.equal(notice(), '관계표에 올리지 않았습니다. 올리려면 kadan hierarchy add lead @user (상위 역할이 있으면 @user 대신 그 이름)');
  assert.match(notice({roleProfile: 'worker'}), NOTICE);
  assert.match(notice({role: "a;b'c"}), /add 'a;b'\\''c' @user /, '셸이 달리 읽을 글자는 감싼다');
  for (const [label, extra] of [
    ['역할이 띄움', {creator: 'boss'}],
    ['감시기가 띄움', {creator: 'watch'}],
    ['이미 관계표에 있음', {role: 'boss'}],
    ['자유 세션', {roleProfile: 'solo'}],
    ['비서', {role: '비서', roleProfile: 'secretary'}],
    ['감시기', {cmd: 'node /x/src/cli.mjs watch'}],
    ['대시보드', {cmd: 'kadan dashboard --port 1'}],
    ['옛 상황판', {cmd: 'kadan wall'}],
    ['관계표를 모름', {entries: []}],
    ['관계표에 올릴 수 없는 이름', {role: 'a b'}],
    ['사용자를 가리키는 예약 이름', {role: '@user'}],
  ]) assert.equal(notice(extra), null, label);
  fs.writeFileSync(file, '{');
  assert.equal(notice(), null, '깨진 관계표');
  fs.renameSync(file, `${file}.moved`);
  assert.equal(notice(), null, '없는 관계표 파일');
});

test('실제 start: 안내에 적힌 명령을 그대로 치면 관계표에 오르고 다시 안내하지 않는다', {
  skip: spawnSync('tmux', ['-V']).status !== 0 && 'tmux 없음',
}, t => {
  const {home, file} = table();
  const socket = `kadan-unregistered-${process.pid}`;
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none',
    KADAN_NOTIFY: 'off'};
  delete env.KADAN_ROLE;
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args],
    {env: {...env, ...extra}, cwd: os.tmpdir(), encoding: 'utf8'});
  const start = (role, args = ['--cmd', 'sleep 600'], extra) => {
    const result = run(['start', role, '--hidden', ...args], extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout + result.stderr;
  };
  const rows = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  t.after(() => {
    console.error(`격리 소켓 kill-server: -L ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'});
  });
  // 관계표를 읽은 감시기가 없는 환경에서는 조용하다.
  assert.doesNotMatch(start('before'), NOTICE);
  appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch'}, home);

  const output = start('lead');
  const lines = output.split('\n').filter(line => NOTICE.test(line));
  assert.equal(lines.length, 1, output);
  assert.deepEqual(rows(), {boss: '@user'}, '안내만 하고 등록하지 않는다');
  const [, command] = lines[0].match(/올리려면 kadan (.+?) \(/);
  const added = run(command.split(' '));
  assert.equal(added.status, 0, added.stderr);
  assert.equal(JSON.parse(added.stdout).registered, true);
  assert.deepEqual(rows(), {boss: '@user', lead: '@user'});
  // 등록 명령이 거절하는 예약 이름에는 안내하지 않는다.
  assert.doesNotMatch(start('@user'), NOTICE);
  // 살아 있는 역할에 다시 붙어도 이미 올라 있으면 조용하다.
  assert.doesNotMatch(start('lead', []), NOTICE);

  assert.doesNotMatch(start('kid', ['--cmd', 'sleep 600'], {KADAN_ROLE: 'boss'}), NOTICE);
  assert.equal(rows().kid, 'boss');
  assert.doesNotMatch(start('child', ['--cmd', 'sleep 600', '--parent', 'boss']), NOTICE);
  assert.doesNotMatch(start('memo', ['--cmd', 'sleep 600', '--profile', 'solo']), NOTICE);
  assert.doesNotMatch(start('memo', []), NOTICE);

  // 카단 도구 세션은 다시 붙을 때 명령이 없어도 처음 띄운 명령으로 가린다.
  const tool = path.join(home, 'kadan');
  fs.writeFileSync(tool, '#!/bin/sh\nexec sleep 600\n', {mode: 0o755});
  assert.doesNotMatch(start('tool', ['--cmd', `${tool} wall`]), NOTICE);
  assert.doesNotMatch(start('tool', []), NOTICE);
  assert.match(start('before', []), NOTICE, '올리지 않은 역할에 다시 붙으면 알린다');
});
