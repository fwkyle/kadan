// 홈을 스스로 안 만드는 시험 파일끼리 같은 원장을 쓰지 않는지 본다(2026-12-24: 6개 파일이 한 default-home에 함께 썼다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));

test('실행기: 홈이 없으면 시험 파일마다 빈 임시 홈을 따로 주고, 따로 준 홈은 그대로 넘긴다', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-file-home-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const files = ['a', 'b', 'c'].map(name => path.join(dir, `${name}.test.mjs`));
  for (const file of files) fs.writeFileSync(file, `import test from 'node:test';import fs from 'node:fs';
test('probe', () => { const home = process.env.KADAN_HOME;
  fs.writeFileSync(${JSON.stringify(file)} + '.json', JSON.stringify({home, before: fs.readdirSync(home),
    outer: [process.env.TMUX, process.env.TMUX_PANE, process.env.CARGO_BUILD_JOBS].filter(Boolean)}));
  fs.writeFileSync(home + '/mark-' + process.pid, ''); });`);
  const seen = extra => {
    const env = {...process.env, ...extra};
    delete env.NODE_TEST_CONTEXT;
    if (!extra.KADAN_HOME) delete env.KADAN_HOME;
    const r = spawnSync(process.execPath, [runner, ...files], {env, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return files.map(file => JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')));
  };
  const own = seen({TMUX: '/nonexistent/fake,1,0', TMUX_PANE: '%0', CARGO_BUILD_JOBS: '4'});
  assert.equal(new Set(own.map(x => x.home)).size, 3, '파일마다 다른 홈');
  for (const {home, before, outer} of own) {
    assert.deepEqual(outer, [], '바깥 tmux·cargo 값을 시험에 물려주지 않는다');
    assert.match(home, /\/kadan-run-[^/]+\/default-home\/\d+$/);
    assert.deepEqual(before, [], '다른 파일의 기록이 보이지 않는다');
  }
  const given = path.join(dir, 'given');
  fs.mkdirSync(given);
  assert.deepEqual(seen({KADAN_HOME: given}).map(x => x.home), [given, given, given]);
});

// 2026-12-24 solo-profile-cli: kill-server 뒤에도 화면 기록 자식이 홈에 써서 끝날 때 ENOTEMPTY로 실패했다.
// 자식은 정해진 시간만 쓰고 끝난다. 재시도가 실제로 기다리지 않으면(retryDelay가 1000보다 작으면) 이 시험이 실패한다.
test('isolated-home: 끝날 때 자식이 아직 홈에 쓰고 있어도 기다렸다 지우고 성공으로 끝난다', () => {
  const writer = `const fs = require('fs'), end = Date.now() + 400; let i = 0; console.log('ready');
while (Date.now() < end) { try { fs.writeFileSync(process.argv[1] + '/part-' + (i++ % 50), ''); } catch {} }`;
  const body = `import ${JSON.stringify(new URL('./helpers/isolated-home.mjs', import.meta.url).href)};
import {spawn} from 'node:child_process'; import {once} from 'node:events';
const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}, process.env.KADAN_HOME],
  {stdio: ['ignore', 'pipe', 'ignore']});
await once(child.stdout, 'data');
console.log(process.env.KADAN_HOME); process.exit(0);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /kadan-test-home-/);
  assert.equal(fs.existsSync(r.stdout.trim()), false, '홈을 지웠다');
});
