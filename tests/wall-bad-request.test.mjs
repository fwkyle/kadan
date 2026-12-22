// 잘못된 요청 주소나 요청 처리 중 예외 하나로 관제 서버 프로세스가 죽지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';

const childFile = fileURLToPath(new URL('./helpers/wall-bad-request-child.mjs', import.meta.url));

async function startServer(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wall-bad-'));
  const child = spawn(process.execPath, [childFile],
    {env: {...process.env, KADAN_HOME: home}, stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
  t.after(() => stopChild(child));
  const server = {child, stderr: ''};
  child.stderr.on('data', data => { server.stderr += data; });
  const [{port}] = await once(child, 'message');
  assert.notEqual(port, 8790, '운영 대시보드가 아닌 격리 포트여야 한다');
  // fetch는 주소를 고쳐 보내므로 경로를 날것으로 보낸다. 연결이 끊기면 {error}로 돌려준다.
  server.get = (rawPath, headers = {}) => new Promise(resolve => {
    const request = http.request({host: '127.0.0.1', port, path: rawPath, headers, agent: false, timeout: 5000}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', data => { body += data; });
      response.on('error', error => resolve({error: error.code}));
      response.on('end', () => resolve({status: response.statusCode, body}));
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('응답 없음'), {code: 'TIMEOUT'})));
    request.on('error', error => resolve({error: error.code}));
    request.end();
  });
  server.arm = async fault => { child.send({fault}); await once(child, 'message'); };
  server.assertAlive = async () => {
    assert.equal(child.exitCode, null, `서버가 종료됨: ${server.stderr.slice(0, 300)}`);
    assert.equal((await server.get('/')).status, 200, '이어지는 정상 요청');
  };
  return server;
}

test('주소로 읽을 수 없는 요청은 400으로 끝나고 서버가 계속 응답한다', async t => {
  const server = await startServer(t);
  for (const rawPath of ['//', '///', 'http://', '//[']) {
    const result = await server.get(rawPath);
    assert.equal(result.status, 400, `${rawPath}: ${JSON.stringify(result)} ${server.stderr.slice(0, 200)}`);
    assert.equal(result.body, '잘못된 요청 주소');
  }
  await server.assertAlive();
  // 읽을 수 있는 주소의 접근 판정은 그대로다.
  assert.equal((await server.get('/', {host: 'outside.example'})).status, 403);
  assert.equal((await server.get('//outside.example/', {host: 'outside.example'})).status, 403);
});

test('요청 처리 중 예기치 않은 예외는 내부 내용 없는 500으로 끝나고 서버가 계속 응답한다', async t => {
  const server = await startServer(t);
  assert.equal((await server.get('/')).status, 200);
  await server.arm('now');
  const result = await server.get('/');
  assert.equal(result.status, 500, `${JSON.stringify(result)} ${server.stderr.slice(0, 200)}`);
  assert.doesNotMatch(result.body, /secret-path|\.mjs|Error/);
  await server.assertAlive();
  assert.match(server.stderr, /secret-path/, '원인은 서버 기록에 남는다');
});

test('헤더를 보낸 뒤의 예외는 그 연결만 끊고 서버가 계속 응답한다', async t => {
  const server = await startServer(t);
  await server.arm('end');
  const result = await server.get('/api/dashboard/storage');
  assert.equal(result.error, 'ECONNRESET', JSON.stringify(result));
  await server.assertAlive();
});
