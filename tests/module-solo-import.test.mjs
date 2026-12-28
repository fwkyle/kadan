// 모듈끼리 서로 불러 쓰면(순환 import) 어느 모듈을 먼저 읽느냐에 따라 시작이 실패한다. board-progress.mjs를 먼저 읽으면
// "Cannot access 'progressGroups' before initialization"으로 죽었다(KDN-TODO-1065). src의 모든 모듈을 하나씩 새 프로세스에서 불러온다.
// 불러오기만 한다: 임시 홈·격리 소켓이고 운영 홈·운영 tmux에 닿지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const src = path.resolve(import.meta.dirname, '../src');
const files = fs.readdirSync(src, {recursive: true}).filter(file => file.endsWith('.mjs')).sort();
// 불러오면 바로 일하는 실행 파일. 인자가 없으면 사용법 오류(종료 코드 2)로 끝난다. 초기화 오류는 1이라 구별된다.
const PROGRAMS = new Map([['senior-session-run.mjs', 2], ['watch-call-process.mjs', 2]]);
const LANES = Math.min(4, os.availableParallelism());

const load = file => new Promise(resolve => {
  const {PATH, TMPDIR, KADAN_HOME} = process.env;
  const child = spawn(process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(path.join(src, file)).href)})`], {
      cwd: KADAN_HOME, stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000,
      env: {PATH, ...(TMPDIR && {TMPDIR}), HOME: KADAN_HOME, KADAN_HOME, KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off',
        KADAN_SOCKET: `kadan-test-import-${process.pid}`, TMUX_TMPDIR: KADAN_HOME},
    });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', error => resolve({file, code: null, stderr: String(error)}));
  child.once('close', (code, signal) => resolve({file, code: code ?? signal, stderr}));
});

test('src의 모든 모듈은 단독으로 불러와도 초기화 오류가 없다', async t => {
  assert.ok(files.includes('board-progress.mjs') && files.includes(path.join('commands', 'send.mjs')), '하위 폴더까지 훑는다');
  for (const file of PROGRAMS.keys()) assert.ok(files.includes(file), `${file}이 없어졌으면 예외 목록에서도 뺀다`);
  const queue = [...files], failed = [];
  await Promise.all(Array.from({length: LANES}, async () => {
    while (queue.length) {
      const {file, code, stderr} = await load(queue.shift());
      if (code !== (PROGRAMS.get(file) ?? 0)) failed.push(`${file} (종료 ${code}): ${stderr.trim().slice(0, 600)}`);
    }
  }));
  t.diagnostic(`모듈 ${files.length}개`);
  assert.deepEqual(failed, []);
});
