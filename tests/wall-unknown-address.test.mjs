import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createWallServer} from '../src/wall.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';

// Why: 틀린 주소나 없는 슈퍼감독 이름 하나가 전체 수집과 옛 화면 그리기를 돌려 대시보드를 몇 초씩 세웠다
// (TODO:KDN-TODO-139·242(5)·185). 이런 요청은 수집 없이 바로 거절하고, 쓰던 주소는 하나도 막지 않는다.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const emptySnapshot = () => ({center: null, centerError: null, collectedAt: new Date().toISOString(), entries: [],
  ledgerLines: 0, error: null, resources: null, tree: []});

async function serve(options = {}, build = emptySnapshot) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-unknown-address-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const loads = {n: 0};
  const server = createWallServer(() => { loads.n++; return build(); },
    {home, cacheSec: 10, warmAfterMs: 20, gui: true, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  // fetch는 주소와 방법 일부를 바꾸므로 http.request로 그대로 보낸다.
  const call = (method, url, {headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const request = http.request({host: '127.0.0.1', port, method, path: url,
      headers: {...(body === undefined ? {} : {'content-length': Buffer.byteLength(body)}), ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.end(body);
  });
  return {home, loads, server, call};
}

test('KDN-TODO-139: 화면 빌드 서버에서 확장자 없는 없는 주소는 수집 없이 404다', async () => {
  const f = await serve();
  try {
    const wrong = [['GET', '/center'], ['GET', '/아무거나'], ['GET', '/nope?legacy=1'], ['GET', '/nope?fresh=1'],
      ['GET', '/works/update'], ['GET', '/works/nope'], ['HEAD', '/nope'], ['POST', '/nope'], ['PUT', '/nope'],
      ['GET', '/favicon.ico?legacy=1'], ['POST', '/favicon.ico']];
    for (const [method, url] of wrong) {
      const r = await f.call(method, encodeURI(url));
      assert.equal(r.status, 404, `${method} ${url}`);
      assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8', `${method} ${url}`);
      assert.equal(r.text, method === 'HEAD' ? '' : '없는 주소', `${method} ${url}`);
    }
    await wait(100);
    assert.equal(f.loads.n, 0, '수집도 미리 수집도 하지 않는다');
  } finally { f.server.close(); }
});

test('KDN-TODO-242(5): 알 수 없는 /api/ 주소는 수집 없이 404 JSON이다', async () => {
  for (const gui of [true, false]) {
    const f = await serve({gui});
    try {
      const wrong = [['GET', '/api/nope'], ['GET', '/api/night/repos'], ['GET', '/api/'], ['GET', '/api/nope?legacy=1'],
        ['GET', '/api/nope?fresh=1'], ['GET', '/api/nope.json'], ['GET', '/api/dashboard/nope'],
        ['GET', '/api/dashboard/'], ['HEAD', '/api/nope'], ['POST', '/api/nope']];
      for (const [method, url] of wrong) {
        const r = await f.call(method, url);
        assert.equal(r.status, 404, `${method} ${url} (gui ${gui})`);
        assert.equal(r.headers['content-type'], 'application/json; charset=utf-8', `${method} ${url}`);
        if (method !== 'HEAD') assert.deepEqual(JSON.parse(r.text), {error: '없는 주소'}, `${method} ${url}`);
      }
      await wait(100);
      assert.equal(f.loads.n, 0, `수집도 미리 수집도 하지 않는다 (gui ${gui})`);
    } finally { f.server.close(); }
  }
});

test('없는 주소에 fresh를 붙여도 기억해 둔 수집을 비우지 않는다', async () => {
  const f = await serve({warmAfterMs: 3_600_000});
  try {
    assert.equal((await f.call('GET', '/api/cards')).status, 200);
    assert.equal(f.loads.n, 1);
    for (const url of ['/nope?fresh=1', '/api/nope?fresh=1']) assert.equal((await f.call('GET', url)).status, 404);
    assert.equal((await f.call('GET', '/?legacy=1')).status, 200);
    assert.equal(f.loads.n, 1, '앞 수집을 그대로 쓴다');
  } finally { f.server.close(); }
});

test('조회 주소에 받지 않는 방법으로 온 요청도 수집 없이 끝난다', async () => {
  const f = await serve({warmAfterMs: 3_600_000});
  try {
    for (const [method, url] of [['PUT', '/api/autopilot/repos'], ['DELETE', '/api/autopilot/repos'],
      ['HEAD', '/api/autopilot/repos'], ['HEAD', '/runners/compare'], ['POST', '/runners/compare-report'], ['HEAD', '/runners/compare-report']]) {
      const r = await f.call(method, url), api = url.startsWith('/api/');
      assert.deepEqual([r.status, r.headers['content-type']],
        [404, api ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8'], `${method} ${url}`);
    }
    for (const url of ['/api/operations-flow', '/api/operations-flow/mail']) {
      assert.equal((await f.call('PUT', url)).status, 405, url);
    }
    assert.equal(f.loads.n, 0);
  } finally { f.server.close(); }
});

test('쓰던 주소는 하나도 막지 않는다', async () => {
  const f = await serve();
  const ours = r => r.status === 404 && r.text.includes('없는 주소');
  try {
    const gets = ['/', '/?legacy=1', '/?card=a%2Fb&detail=1', '/dashboard-assets/none.js', '/runners/compare',
      '/runners/compare-report', '/api/cards', '/api/autopilot/repos', '/api/operations-flow',
      '/api/operations-flow/mail?work=a&ref=b',
      ...['status', 'summary', 'decisions', 'mail', 'mail-body', 'ledger', 'runs', 'sessions', 'runners', 'create',
        'workspace', 'detail', 'kanban', 'flow-unconfirmed', 'review-result', 'worktime', 'session', 'storage', 'how-to', 'presets',
        'today', 'today-work', 'today-decision', 'sleeping', 'roles'].map(name => '/api/dashboard/' + name)];
    for (const url of gets) assert.ok(!ours(await f.call('GET', url)), 'GET ' + url);
    const posts = ['/ask', '/secretary/start', '/roles/restart', '/cards/update', '/cards/create', '/decisions/answer',
      ...['compare', 'set', 'preset-save', 'machine-save', 'preset', 'fallback', 'favorite', 'preset-add',
        'preset-rename', 'preset-remove', 'preset-import', 'preset-export', 'runner', 'model-add', 'model-remove',
        'models-list', 'idle-hours']
        .map(name => '/runners/' + name), '/api/autopilot/repos',
      ...['create', 'update', 'link', 'unlink', 'execute', 'mail', 'complete', 'cancel', 'reopen']
        .map(name => '/works/' + name)];
    // 폼이 아닌 본문이라 저장은 하지 않는다. 주소를 처리하는 곳까지 갔다는 뜻의 415만 본다.
    const plain = {body: 'x', headers: {'content-type': 'text/plain'}};
    for (const url of posts) assert.equal((await f.call('POST', url, plain)).status, 415, url);
  } finally { f.server.close(); }
});

test('KDN-TODO-185: 슈퍼감독이 아닌 이름은 수집 없이 같은 문구로 400이다', async () => {
  const f = await serve();
  const get = name => f.call('GET', '/api/dashboard/status?super=' + encodeURIComponent(name));
  const plain = 'text/plain; charset=utf-8';
  try {
    const unknown = await get('qa-없는역할');
    assert.deepEqual([unknown.status, unknown.headers['content-type'], unknown.text],
      [400, plain, '저장소 확인 불가: 관계표를 읽지 못해 슈퍼감독별로 거를 수 없습니다']);
    const file = path.join(f.home, 'hierarchy.json');
    fs.writeFileSync(file, JSON.stringify({'qa-총괄': '@user', 'qa-평범': 'qa-총괄', 'qa-레포슈퍼': 'qa-총괄'}));
    const t = new Date().toISOString();
    appendLedger({kind: 'hierarchy-loaded', path: file, by: 'watch', t}, f.home);
    const started = [['qa-총괄', 'super'], ['qa-평범', 'worker'], ['qa-레포슈퍼', 'super'], ['qa-표밖', 'super']];
    for (const [role, roleProfile] of started) {
      appendLedger({kind: 'start', role, session: 'kadan-' + role, roleProfile, by: '사람', t}, f.home);
    }
    for (const name of ['qa-없는역할', 'qa-평범', 'qa-표밖', 'toString', '__proto__']) {
      const r = await get(name);
      assert.deepEqual([r.status, r.headers['content-type'], r.headers['cache-control'], r.text],
        [400, plain, 'no-store', `저장소 확인 불가: 슈퍼감독(--profile super)으로 시작한 역할이 아님: ${name}`]);
    }
    await wait(100);
    assert.equal(f.loads.n, 0, '이름이 틀리면 수집하지 않는다');
    await get('qa-레포슈퍼');
    assert.ok(f.loads.n > 0, '맞는 이름은 지금처럼 수집까지 간다');
  } finally { f.server.close(); }
});
