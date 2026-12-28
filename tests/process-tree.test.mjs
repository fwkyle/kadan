import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {spawn, spawnSync} from 'node:child_process';
import {openFilesOf, processStartedAt} from '../src/process-tree.mjs';
import {liveSecretaryTranscript} from '../src/secretary-resume.mjs';
import {stopChild} from './helpers/child-cleanup.mjs';
import {restartDeps} from '../src/commands/restart.mjs';

test('시작 시각: ps lstart를 C 로케일로 읽고 Unix 밀리초로 반환한다', () => {
  const output = 'Tue Nov 10 11:00:00 2026';
  const actual = processStartedAt('200', (command, args, options) => {
    assert.equal(command, 'ps');
    assert.deepEqual(args, ['-o', 'lstart=', '-p', '200']);
    assert.equal(options.env.LC_ALL, 'C');
    assert.equal(options.timeout, 2000);
    return {status: 0, stdout: `  ${output}\n`};
  });
  assert.equal(actual, new Date(2026, 10, 10, 11, 0, 0).getTime());
  assert.equal(restartDeps(process.env.KADAN_HOME, {env: {KADAN_WINDOW: 'none'}}).processStartedAt,
    processStartedAt);
});

test('시작 시각: 없는 프로세스·명령 실패·시간 초과·해석 불가·잘못된 PID는 거절한다', () => {
  for (const result of [
    {status: 1, stdout: ''}, {status: null, error: new Error('timeout')},
    {status: 0, stdout: ''}, {status: 0, stdout: 'not a date'},
  ]) {
    assert.throws(() => processStartedAt('200', () => result), /시작 시각 조회 실패/);
  }
  for (const pid of ['0', '-1', '1,2', '']) {
    assert.throws(() => processStartedAt(pid, () => assert.fail('ps 호출 금지')), /시작 시각/);
  }
});

// 가짜 조회: pane 20 아래에 본체 21과 짧은 자식 22가 있다. lsof와 "빠진 PID 확인" ps의 답만 바꾼다.
const ROLLOUT = '/fixture/sessions/rollout-exact.jsonl';
const LIVE = `p20\nfcwd\nn/fixture\np21\nf3\nn${ROLLOUT}\n`;
const lookup = (lsof, missing = {status: 1, stdout: '', stderr: ''}) => (command, args) => {
  if (command === 'lsof') return {signal: null, stderr: '', ...lsof};
  if (args[0] === '-axo') return {status: 0, stdout: '20 1\n21 20\n22 21\n'};
  assert.deepEqual([command, args.at(-1)], ['ps', '22'], '빠진 PID만 다시 확인한다');
  return missing;
};

test('열린 파일: 짧은 자식이 사이에 끝나 lsof가 1로 끝나도 산 프로세스의 대화 파일을 찾는다', () => {
  const exited = lookup({status: 1, stdout: LIVE});
  assert.equal(liveSecretaryTranscript('20', exited), ROLLOUT);
  assert.deepEqual(openFilesOf(['20', '21', '22'], exited), ['/fixture', ROLLOUT]);
  const zombie = lookup({status: 1, stdout: LIVE}, {status: 0, stdout: 'Z+\n', stderr: ''});
  assert.equal(liveSecretaryTranscript('20', zombie), ROLLOUT, '끝났지만 거두지 않은 자식(좀비)도 같다');
});

for (const [label, run] of Object.entries({
  '실행 오류': lookup({status: null, stdout: '', error: new Error('ENOENT')}),
  '시간 초과(일부 출력)': lookup({status: null, signal: 'SIGTERM', stdout: LIVE, error: new Error('ETIMEDOUT')}),
  '종료 1, 출력 없음': lookup({status: 1, stdout: ''}),
  '다른 종료 코드': lookup({status: 2, stdout: LIVE}),
  '빠진 PID 없이 종료 1': lookup({status: 1, stdout: `${LIVE}p22\n`}),
  '살아 있는 자식을 못 읽음': lookup({status: 1, stdout: LIVE}, {status: 0, stdout: 'S+\n', stderr: ''}),
  '빠진 PID 확인 실패': lookup({status: 1, stdout: LIVE}, {status: null, stdout: '', stderr: '', error: new Error('ETIMEDOUT')}),
  'lsof 오류 진단': lookup({status: 1, stdout: LIVE, stderr: 'lsof: Permission denied\n'}),
  'ps 오류 진단': lookup({status: 1, stdout: LIVE}, {status: 1, stdout: '', stderr: 'ps: Operation not permitted\n'}),
  '열린 파일 줄 없음': lookup({status: 1, stdout: 'p20\np21\n'}),
  'lsof 출력 없음(null)': lookup({status: 1, stdout: null}),
  'lsof 출력 없음(종료 0)': lookup({status: 0, stdout: undefined}),
  'lsof 진단 없음(null)': lookup({status: 1, stdout: LIVE, stderr: null}),
  'ps 출력 없음(null)': lookup({status: 1, stdout: LIVE}, {status: 1, stdout: null, stderr: ''}),
  'ps 진단 없음(null)': lookup({status: 1, stdout: LIVE}, {status: 1, stdout: '', stderr: null}),
})) {
  test(`열린 파일: 실제 조회 실패는 계속 거절한다(${label})`, () => {
    assert.throws(() => openFilesOf(['20', '21', '22'], run), /열린 파일 조회 실패/);
    assert.throws(() => liveSecretaryTranscript('20', run), /비서 대화 파일 조회 실패/);
  });
}

test('열린 파일: 실제 lsof로 끝난 PID가 섞인 조회도 산 프로세스의 파일을 돌려준다', async t => {
  const file = path.join(fs.realpathSync(process.env.KADAN_HOME), 'rollout-live.jsonl');
  fs.writeFileSync(file, '');
  const child = spawn(process.execPath, ['-e', 'fs.openSync(process.argv[1]);console.log(1);setInterval(()=>{},1000)', file],
    {stdio: ['ignore', 'pipe', 'ignore']});
  t.after(() => stopChild(child));
  await once(child.stdout, 'data');
  // 산 PID만 물어도 경고를 내는 환경(리눅스의 특수 파일 시스템 등)에서는 오류 진단과 구별할 수 없어 실패 닫힘이 맞다.
  if (spawnSync('lsof', ['-p', String(child.pid), '-Fn'], {encoding: 'utf8'}).stderr) return t.skip('이 환경의 lsof는 평소에도 경고를 낸다');
  const exited = spawnSync(process.execPath, ['-e', '0']).pid;
  assert.ok(openFilesOf([child.pid, exited]).includes(file));
  assert.throws(() => openFilesOf([exited]), /열린 파일 조회 실패/);
});
