// 저장소 정책 목록(`/api/autopilot/repos`)이 업무 저장소의 git origin을 서버를 세우지 않고 읽는다(KDN-TODO-140).
// Why: 저장소 경로 130곳에 git을 하나씩 기다려, 화면을 열 때마다 대시보드가 1.8초 멈추고 현황도 그만큼 늦었다(2026-12-31 운영 실측).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createOriginReader, readGitOrigins} from '../src/git-origins.mjs';
import {gitOriginGithub, listRepos, setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {createWallServer} from '../src/wall.mjs';
import {WorkStore} from '../src/work-store.mjs';

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
function newWork(home, key, repoPath) {
  fs.mkdirSync(repoPath, {recursive: true}); // 업무는 있는 폴더에만 만들어진다
  new WorkStore(home).create({key, title: key, goal: 'g', scope: 's', acceptance: 'a', owner: 'a-감독', repoPath});
}
// 진짜 git 저장소를 만든다. url이 없으면 origin이 없는 저장소다.
function gitRepo(root, name, url) {
  const dir = path.join(root, name);
  execFileSync('git', ['init', '-q', '--template=', dir]);
  if (url) execFileSync('git', ['-C', dir, 'config', 'remote.origin.url', url]);
  return dir;
}
// 화면이 부르는 그대로 창구를 부른다. 응답과 기억한 본문을 돌려준다.
async function getRepos(handler) {
  const out = {status: null, body: '', remembered: []};
  const res = {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }};
  await handler.handle({method: 'GET', headers: {}}, res, new URL('http://x/api/autopilot/repos'),
    {remember: body => out.remembered.push(body)});
  return out;
}

test('여러 저장소의 origin을 읽은 값은 하나씩 읽는 gitOriginGithub와 같다', async () => {
  const root = tmp('kadan-origins-');
  const forms = [
    ['https', 'https://github.com/Acme/App.git', 'acme/app'],
    ['https-user', 'https://someone@github.com/acme/app', 'acme/app'],
    ['ssh', 'ssh://git@github.com/acme/app.git', 'acme/app'],
    ['scp', 'git@github.com:acme/app.git', 'acme/app'],
    ['scp-alias', 'git@github-work:acme/app.git', 'acme/app'],
    ['scp-slash', 'git@github.com/acme/app.git', 'acme/app'],
    ['다른 곳', 'https://gitlab.com/acme/app.git', null],
    ['폴더 주소', '/srv/git/app.git', null],
    ['origin 없음', null, null],
  ];
  const expected = new Map(forms.map(([name, url, github]) => [gitRepo(root, name, url), github]));
  expected.set(path.join(root, '없는 폴더'), null);
  const paths = [...expected.keys()];
  assert.deepEqual(new Map(paths.map(p => [p, gitOriginGithub(p)])), expected, '하나씩 읽은 값');
  const found = await readGitOrigins(paths);
  assert.deepEqual(new Map(paths.map(p => [p, found.get(p)])), expected, '함께 읽은 값');
});

test('같은 경로는 한 번만, 절대 경로만, 한 번에 정한 수까지만 읽고, 하나가 실패해도 나머지를 읽는다', async () => {
  const asked = [];
  let now = 0, most = 0;
  const read = async p => {
    asked.push(p); most = Math.max(most, ++now);
    await new Promise(resolve => setImmediate(resolve));
    now--;
    if (p === '/r/3') throw new Error('읽지 못함');
    return `https://github.com/acme${p}.git\n`.replace('/r/', '/r');
  };
  const paths = Array.from({length: 20}, (_, i) => `/r/${i}`);
  const found = await readGitOrigins([...paths, ...paths, 'relative', undefined, null, ''], {limit: 4, read});
  assert.deepEqual([...asked].sort(), [...paths].sort());
  assert.equal(most, 4);
  assert.deepEqual([found.size, found.get('/r/3'), found.get('/r/7')], [20, null, 'acme/r7']);
  assert.equal((await readGitOrigins([], {read})).size, 0);
});

test('겹친 조회는 도는 읽기를 나눠 쓰고, 끝난 뒤와 경로가 다를 때는 새로 읽는다', async () => {
  const reads = [];
  const origins = createOriginReader(paths => new Promise((resolve, reject) => reads.push({paths, resolve, reject})));
  const a = origins(['/a']), b = origins(['/a']), c = origins(['/a', '/c']);
  assert.deepEqual(reads.map(r => r.paths), [['/a'], ['/a', '/c']]);
  const first = new Map([['/a', 'acme/a']]);
  reads[0].resolve(first); reads[1].reject(new Error('실패'));
  assert.equal(await a, first); assert.equal(await b, first);
  await assert.rejects(c, /실패/);
  void origins(['/a', '/c']);
  assert.equal(reads.length, 3, '끝난 값도 실패도 붙들지 않는다');
});

test('git이 끝나지 않은 동안 현황 요청이 먼저 답을 받고, 겹친 목록 조회는 git을 한 번만 띄운다', async () => {
  const root = tmp('kadan-origins-gate-'), home = path.join(root, 'home'), bin = path.join(root, 'bin');
  const gate = path.join(root, 'gate'), log = path.join(root, 'log');
  fs.mkdirSync(home); fs.mkdirSync(bin);
  newWork(home, 'site/w1', path.join(root, 'site'));
  // 문(gate) 파일이 생겨야 끝나는 git. 하나씩 기다리던 코드에서는 현황 요청이 3초 제한에 걸릴 때까지 답을 받지 못했다.
  const script = ['#!/bin/sh', 'echo call >> "$GATE_LOG"', 'while [ ! -f "$GATE" ]; do sleep 0.02; done',
    'echo https://github.com/acme/site.git', ''];
  fs.writeFileSync(path.join(bin, 'git'), script.join('\n'), {mode: 0o755});
  const saved = process.env.PATH;
  Object.assign(process.env, {PATH: `${bin}:${saved}`, GATE: gate, GATE_LOG: log});
  const center = {cards: [], roles: [], boards: [], unregistered: [], runtimeKnown: true};
  const snapshot = () => ({center, centerError: null, collectedAt: new Date().toISOString(), entries: [],
    ledgerLines: 0, error: null, resources: null, tree: []});
  const server = createWallServer(snapshot, {home, cacheSec: 10});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, order = [];
  const list = async () => {
    const response = await fetch(`${base}/api/autopilot/repos`);
    order.push('목록');
    return (await response.json()).repos.map(r => [r.github, r.repo]);
  };
  try {
    const lists = [list(), list()];
    while (!fs.existsSync(log)) await new Promise(resolve => setTimeout(resolve, 5)); // git이 떴다
    const status = await fetch(`${base}/api/dashboard/status`);
    order.push('현황');
    assert.equal(status.status, 200); await status.text();
    fs.writeFileSync(gate, '');
    assert.deepEqual(await Promise.all(lists), [[['acme/site', 'site']], [['acme/site', 'site']]]);
    assert.deepEqual(order, ['현황', '목록', '목록']);
    assert.equal(fs.readFileSync(log, 'utf8'), 'call\n');
  } finally {
    server.close(); process.env.PATH = saved; delete process.env.GATE; delete process.env.GATE_LOG;
  }
});

test('창구의 본문은 업무 전체를 읽어 만들던 목록과 같다', async () => {
  const root = tmp('kadan-origins-same-'), home = path.join(root, 'home');
  fs.mkdirSync(home);
  const app = gitRepo(root, 'app', 'https://github.com/acme/app.git');
  const web = gitRepo(root, 'web', 'git@github.com:acme/web.git');
  newWork(home, 'zeta/w1', app); newWork(home, 'alpha/w2', app); newWork(home, 'web/w3', web);
  newWork(home, 'none/w4', gitRepo(root, 'none', null));
  setRepoPolicy(home, {repo: 'acme/saved', deployBranch: 'main', by: '사람'});
  const before = JSON.stringify(listRepos(home, new WorkStore(home).list()));
  const {status, body, remembered} = await getRepos(createCenterHandler(home));
  assert.equal(status, 200); assert.equal(body, before);
  assert.deepEqual(JSON.parse(body).repos.map(r => [r.github, r.repo]),
    [['acme/app', 'alpha'], ['acme/saved', null], ['acme/web', 'web']]);
  assert.deepEqual(remembered, [before]);
});

test('git을 기다리는 사이 저장한 정책은 응답과 기억한 본문에 모두 들어 있다', async () => {
  const home = tmp('kadan-origins-save-'), site = tmp('kadan-origins-site-');
  newWork(home, 'site/w1', site);
  let open;
  const readOrigins = () => new Promise(resolve => { open = () => resolve(new Map([[site, 'acme/site']])); });
  const pending = getRepos(createCenterHandler(home, {readOrigins}));
  setRepoPolicy(home, {repo: 'acme/site', deployBranch: 'main', by: '사람'});
  open();
  const {body, remembered} = await pending;
  assert.equal(JSON.parse(body).repos[0].settings.deployBranch, 'main');
  assert.deepEqual(remembered, [body]);
});

test('업무 이력 가운데가 깨져도 목록은 보이고, 현재값이 깨지면 409로 끝나며 기억하지 않는다', async () => {
  const home = tmp('kadan-origins-damaged-'), site = tmp('kadan-origins-site-'), stream = 'works/site/w1/events.jsonl';
  newWork(home, 'site/w1', site);
  new WorkStore(home).change('site/w1', 'update', {progress: '한 줄'}, {revision: 1, note: '시험'});
  const damage = change => {
    const db = new DatabaseSync(path.join(home, 'kadan.sqlite'));
    try { change(db); } finally { db.close(); }
  };
  const handler = () => createCenterHandler(home, {readOrigins: async () => new Map([[site, 'acme/site']])});
  damage(db => {
    db.exec('DROP TRIGGER events_no_update');
    db.prepare("UPDATE events SET payload=json_set(payload,'$.revision',9) WHERE stream=? AND seq=1").run(stream);
  });
  assert.throws(() => new WorkStore(home).list(), /손상/);
  const shown = await getRepos(handler());
  assert.equal(shown.status, 200);
  assert.deepEqual(JSON.parse(shown.body).repos.map(r => r.github), ['acme/site']);
  damage(db => db.prepare("UPDATE heads SET payload=json_set(payload,'$.repoPath','/x') WHERE stream=?").run(stream));
  const refused = await getRepos(handler());
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.remembered, []);
});
