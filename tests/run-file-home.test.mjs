// 홈을 스스로 안 만드는 시험 파일끼리 같은 원장을 쓰지 않는지 본다(2026-12-24: 6개 파일이 한 default-home에 함께 썼다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {removeTree} from './helpers/remove-tree.mjs';

const runner = new URL('./run.mjs', import.meta.url).pathname;

test('실행기: 홈이 없으면 시험 파일마다 빈 임시 홈을 따로 주고, 따로 준 홈은 그대로 넘긴다', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-file-home-'));
  t.after(() => removeTree(dir));
  const files = ['a', 'b', 'c'].map(name => path.join(dir, `${name}.test.mjs`));
  for (const file of files) fs.writeFileSync(file, `import test from 'node:test';import fs from 'node:fs';
test('probe', () => { const home = process.env.KADAN_HOME;
  fs.writeFileSync(${JSON.stringify(file)} + '.json', JSON.stringify({home, before: fs.readdirSync(home)}));
  fs.writeFileSync(home + '/mark-' + process.pid, ''); });`);
  const seen = extra => {
    const env = {...process.env, ...extra};
    delete env.NODE_TEST_CONTEXT;
    if (!extra.KADAN_HOME) delete env.KADAN_HOME;
    const r = spawnSync(process.execPath, [runner, ...files], {env, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return files.map(file => JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')));
  };
  const own = seen({});
  assert.equal(new Set(own.map(x => x.home)).size, 3, '파일마다 다른 홈');
  for (const {home, before} of own) {
    assert.match(home, /\/kadan-run-[^/]+\/default-home\/\d+$/);
    assert.deepEqual(before, [], '다른 파일의 기록이 보이지 않는다');
  }
  const given = path.join(dir, 'given');
  fs.mkdirSync(given);
  assert.deepEqual(seen({KADAN_HOME: given}).map(x => x.home), [given, given, given]);
});
