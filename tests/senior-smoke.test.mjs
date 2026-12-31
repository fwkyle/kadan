import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

// 시니어 실측 도구(scripts/senior-smoke.mjs)의 --file 전달(KDN-TODO-128). 실제 모델은 부르지 않는다:
// 미리 읽히는 조각이 그 프로세스의 spawnSync를 가짜로 바꿔 카단 호출 인자만 적는다. 바꾸기에 실패해도 모델에 닿지 않게
// PATH에는 빈 폴더만 두고 KADAN_SOCKET을 주지 않는다(기본이 아닌 홈 + 운영 소켓은 보호가 거절한다).
const SMOKE = fileURLToPath(new URL('../scripts/senior-smoke.mjs', import.meta.url));
const ANSWER = '결론: 가\n근거: 나\n위험: 다\n확인할 것: 라\n';

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksmoke-')));
  const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), empty = path.join(root, 'empty'), log = path.join(root, 'calls.log');
  for (const dir of [home, tmp, empty]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(home, 'runner-settings.json'), '{}');
  const preload = path.join(root, 'fake-spawn.mjs');
  fs.writeFileSync(preload, `import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
cp.spawnSync = (command, args) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args.slice(1)) + '\\n');
  return {status: 0, stdout: ${JSON.stringify(ANSWER)}, stderr: ''};
};
syncBuiltinESMExports();
`);
  const files = ['a b.txt', 'c.txt'].map(name => { const file = path.join(root, name); fs.writeFileSync(file, '시험\n'); return file; });
  const run = args => {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, SMOKE, ...args], {encoding: 'utf8',
      cwd: root, env: {PATH: empty, HOME: root, KADAN_HOME: home, TMPDIR: tmp, KADAN_TEST_RUN: '1', KADAN_NOTIFY: 'off'}});
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    return {...result, calls, made: fs.readdirSync(tmp)};
  };
  return {root, files, run};
}

test('실측 도구: --file을 여러 번 주면 순서대로 kadan senior에 그대로 넘기고, 안 주면 지금처럼 --file이 없다', () => {
  const s = setup();
  const r = s.run(['--file', s.files[0], '--effort', 'low', '--file', s.files[1]]);
  assert.equal(r.status, 0, r.stderr);
  const senior = r.calls.find(args => args[0] === 'senior');
  assert.deepEqual(senior.flatMap((arg, i) => arg === '--file' ? [senior[i + 1]] : []), s.files);
  assert.equal(senior[senior.indexOf('--effort') + 1], 'low');
  const plain = setup().run([]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.calls.find(args => args[0] === 'senior').includes('--file'));
});

test('실측 도구: --file 값이 없거나, 없는 파일·상대 경로·모르는 표기면 임시 홈도 만들지 않고 카단도 부르지 않은 채 오류로 끝난다', () => {
  for (const [make, message] of [
    [() => ['--file'], /--file/], [() => ['--file', '--effort', 'low'], /--file/], [() => ['--file', ''], /첨부/],
    [s => ['--file', path.join(s.root, '없음.txt')], /첨부 파일이 없다/], [() => ['--file', 'c.txt'], /절대경로/],
    [s => ['--file', s.files[0], '--file', path.join(s.root, '없음.txt')], /첨부 파일이 없다/], [s => [`--file=${s.files[0]}`], /--file/],
  ]) {
    const s = setup(), args = make(s), r = s.run(args);
    assert.notEqual(r.status, 0, `${args.join(' ')}: ${r.stdout}`); assert.match(r.stderr, message);
    assert.deepEqual(r.made, [], '임시 홈을 만들지 않는다'); assert.deepEqual(r.calls, [], '카단을 부르지 않는다');
  }
});
