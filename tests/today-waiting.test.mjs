import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {createWallServer} from '../src/wall.mjs';
import {emptyWorkFacts} from '../src/work-list-facts.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {parseWaiting, writtenWaiting, WAITING_KINDS} from '../src/work-waiting.mjs';

// Why: 오늘 패널이 열린 업무가 기다리는 것(waiting)을 값으로 받는다(약속: docs/today-panel-api.md "기다리는 것").
// 이 파일은 기대값 표 W1~W14를 시험 이름 앞머리로 단언한다. 쓰기는 실제 CLI(자식 프로세스)와 업무 저장소로, 읽기는 판독기로 한다.
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-waiting-${name}-`)));
const SUP = 'w-감독';
const urlWith = (name, param, value) => {
  const url = new URL(`http://localhost/api/dashboard/${name}`);
  url.searchParams.append(param, value);
  return url;
};
function listUrl(project) { return urlWith('today', 'project', project); }
function workUrl(key) { return urlWith('today-work', 'work', key); }
const NOW = Date.parse('2026-12-02T04:17:00.000Z');

// 격리 홈의 quickstart.json에 닫힌 포트(운영 8790이 아님)를 적는다. 이 시험의 CLI·판독기는 대시보드에 요청하지 않지만,
// 혹시 요청이 나가도 운영이 아니라 닫힌 포트로 가서 실패하게 한다. 포트는 자식 프로세스가 열었다 닫은 임시 포트다.
function writeClosedPort(home) {
  const probe = "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;"
    + "s.close(()=>console.log(p));});";
  const port = Number(spawnSync(process.execPath, ['-e', probe], {encoding: 'utf8'}).stdout);
  assert.ok(port > 0 && port !== 8790, `닫힌 포트: ${port}`);
  fs.writeFileSync(path.join(home, 'quickstart.json'), JSON.stringify({port}));
}
function setup(keys = ['repo/w1']) {
  const home = tmp('home'), repo = tmp('repo');
  createDatabase(home);writeStorageMarker(home, 'sqlite');writeClosedPort(home);
  const store = new WorkStore(home);
  for (const key of keys) {
    store.create({key, title: `t ${key}`, goal: 'g', scope: 's', acceptance: 'a', owner: SUP, repoPath: repo});
  }
  const cliRun = (...args) => spawnSync(process.execPath, [cli, 'work', ...args], {encoding: 'utf8',
    env: {...process.env, KADAN_HOME: home, KADAN_ROLE: SUP, KADAN_NOTIFY: 'off', KADAN_WINDOW: 'none'}});
  const revisionOf = key => String(store.get(key).revision);
  const update = (key, ...flags) => cliRun('update', key, '--revision', revisionOf(key), '--note', '시험', ...flags);
  const close = (action, key) => cliRun(action, key, '--revision', revisionOf(key), '--result', '끝', '--note', '시험');
  const reader = () => createDashboardTodayReader(home, {listSessions: () => []});
  const todayUrl = () => listUrl(repo);
  const itemOf = (key, read = reader()) => read(todayUrl()).open.items.find(item => item.key === key);
  return {home, repo, store, cliRun, update, close, reader, todayUrl, itemOf,
    done: () => { fs.rmSync(home, {recursive: true, force: true});fs.rmSync(repo, {recursive: true, force: true}); }};
}

test('W1 --waiting merge:… 는 업무와 수정 기록과 오늘 목록에 보이고, since는 기록 시각이다', () => {
  const t = setup();
  try {
    const r = t.update('repo/w1', '--waiting', 'merge:PR #30 머지');
    assert.equal(r.status, 0, r.stderr);
    const saved = t.store.get('repo/w1');
    assert.deepEqual(saved.waiting, {kind: 'merge', label: 'PR #30 머지', since: saved.at});
    // 수정 기록: 그 revision 줄에 값이 남고, 이전 줄에는 없다.
    const rows = saved.history;
    assert.equal(rows.at(-1).waiting.label, 'PR #30 머지');
    assert.equal(rows.at(-2).waiting, undefined);
    // work show 출력(CLI)에도 보인다.
    const shown = JSON.parse(t.cliRun('show', 'repo/w1').stdout);
    assert.deepEqual(shown.waiting, saved.waiting);
    assert.deepEqual(t.itemOf('repo/w1').waiting, {kind: 'merge', label: 'PR #30 머지', since: saved.at});
    // 콜론이 더 있어도 첫 콜론이 kind를 가르고 글은 그대로다. 앞뒤 공백은 지운다.
    assert.equal(t.update('repo/w1', '--waiting', 'deploy:  배포: 12시  ').status, 0);
    assert.equal(t.store.get('repo/w1').waiting.label, '배포: 12시');
  } finally { t.done(); }
});

test('W2 --waiting none 은 칸을 비우고 오늘 목록은 null이다', () => {
  const t = setup();
  try {
    assert.equal(t.update('repo/w1', '--waiting', 'verify:운영 확인').status, 0);
    assert.equal(t.update('repo/w1', '--waiting', 'none').status, 0);
    assert.equal(t.store.get('repo/w1').waiting, undefined);
    assert.equal(t.itemOf('repo/w1').waiting, null);
  } finally { t.done(); }
});

test('W3 complete·cancel 은 칸을 비우고 reopen 해도 null이다(보류로 넘어가도 비운다)', () => {
  const t = setup(['repo/w1', 'repo/w2', 'repo/w3']);
  try {
    for (const [key, action] of [['repo/w1', 'complete'], ['repo/w2', 'cancel']]) {
      assert.equal(t.update(key, '--waiting', 'external:외부 회신').status, 0);
      const closed = t.close(action, key);
      assert.equal(closed.status, 0, closed.stderr);
      assert.equal(t.store.get(key).waiting, undefined, action);
      const reopened = t.cliRun('reopen', key, '--revision', String(t.store.get(key).revision), '--note', '시험');
      assert.equal(reopened.status, 0, reopened.stderr);
      assert.equal(t.store.get(key).status, 'open');
      assert.equal(t.store.get(key).waiting, undefined, `${action} 뒤 reopen`);
      assert.equal(t.itemOf(key).waiting, null);
    }
    assert.equal(t.update('repo/w3', '--waiting', 'merge:PR #1').status, 0);
    assert.equal(t.update('repo/w3', '--status', 'hold').status, 0);
    assert.equal(t.store.get('repo/w3').waiting, undefined);
    // 다른 수정(진행 기록)은 칸을 그대로 둔다.
    assert.equal(t.update('repo/w1', '--waiting', 'merge:PR #2').status, 0);
    assert.equal(t.update('repo/w1', '--progress', '진행').status, 0);
    assert.equal(t.store.get('repo/w1').waiting.label, 'PR #2');
  } finally { t.done(); }
});

test('W4 121자·빈 한 줄·콜론 없음·줄바꿈은 거절하고 기록도 revision도 그대로다. 120자는 받는다', () => {
  const t = setup();
  try {
    const before = t.store.get('repo/w1').revision;
    const values = [`merge:${'가'.repeat(121)}`, 'merge:', 'merge:   ', 'PR 머지', 'merge:한 줄\n두 줄', 'merge:한 줄\r두 줄',
      // 앞뒤 줄바꿈은 trim에 지워지기 전에, 가운데 U+2028·U+2029(줄·문단 구분)도 거절한다.
      'merge:\nline', 'merge:line\r\n', 'merge:가\u2028나', 'merge:가\u2029나'];
    for (const value of values) {
      const r = t.update('repo/w1', '--waiting', value);
      assert.equal(r.status, 2, `${JSON.stringify(value)}: ${r.stderr}`);
      assert.match(r.stderr, /--waiting|한 줄|kind|자를 넘/);
      assert.equal(t.store.get('repo/w1').revision, before);
    }
    assert.equal(t.update('repo/w1', '--waiting').status, 2, '값 없는 --waiting');
    assert.equal(t.store.get('repo/w1').revision, before);
    assert.equal(t.update('repo/w1', '--waiting', `merge:${'😀'.repeat(120)}`).status, 0, '120자(코드 포인트)는 받는다');
    assert.equal([...t.store.get('repo/w1').waiting.label].length, 120);
    // 이미 보류인 업무에는 적을 수 없다.
    assert.equal(t.update('repo/w1', '--status', 'hold').status, 0);
    const held = t.update('repo/w1', '--waiting', 'merge:x');
    assert.equal(held.status, 2);
  } finally { t.done(); }
});

test('W4 none에 줄바꿈·U+2028·U+2029가 섞이면 거절하고 칸은 그대로다. 정상 none은 지운다', () => {
  const t = setup();
  try {
    assert.equal(t.update('repo/w1', '--waiting', 'merge:PR #30 머지').status, 0);
    const before = t.store.get('repo/w1');
    for (const value of ['none\n', '\rnone', 'none\u2028', '\u2029none']) {
      const r = t.update('repo/w1', '--waiting', value);
      assert.equal(r.status, 2, `${JSON.stringify(value)}: ${r.stderr}`);
      assert.match(r.stderr, /한 줄/);
      assert.equal(t.store.get('repo/w1').revision, before.revision, '기록이 남지 않는다');
      assert.deepEqual(t.store.get('repo/w1').waiting, before.waiting);
    }
    assert.equal(t.update('repo/w1', '--waiting', 'none').status, 0);
    assert.equal(t.store.get('repo/w1').waiting, undefined);
  } finally { t.done(); }
});

test('W5 모르는 kind와 계산 kind(user-answer·user-turn)는 거절하고 기록이 안 남는다', () => {
  const t = setup();
  try {
    const before = t.store.get('repo/w1').revision;
    for (const value of ['foo:x', 'user-answer:x', 'user-turn:x', ':x', 'Merge:x']) {
      const r = t.update('repo/w1', '--waiting', value);
      assert.equal(r.status, 2, value);
      assert.match(r.stderr, /kind/);
      assert.equal(t.store.get('repo/w1').revision, before);
    }
    assert.deepEqual(WAITING_KINDS, ['merge', 'deploy', 'verify', 'external']);
    assert.equal(parseWaiting('merge:ok').ok, true);
    assert.equal(parseWaiting(7).ok, false);
  } finally { t.done(); }
});

// ── 저장소 없이 판독기에 고정 자료를 넣는 시험(W6~W9, W11~W14) ──
const REPO = '/없는/저장소/waiting';
function fakeWork(id, fields = {}) {
  return {key: `app/${id}`, repo: 'app', id, repoPath: REPO, title: `업무 ${id}`, owner: 'app-감독', status: 'open',
    executions: [], mailRefs: [], progress: '', nextAction: '', turnOwner: '', revision: 1,
    at: '2026-12-01T00:00:00.000Z', by: 'app-감독', ...fields,
    workFacts: {...emptyWorkFacts(), n: 1, ownerChange: {at: '2026-12-01T00:00:00.000Z'},
      opened: {at: '2026-12-01T00:00:00.000Z'}, ended: null}};
}
const decision = (id, fields) => ({id, to: '@user', requestedBy: 'app-감독', question: `질문 ${id}?\n덧붙임`,
  options: ['가', '나'], recommendation: '가', reason: '이유', status: 'open', at: '2026-12-02T03:00:00.000Z', card: null,
  ...fields});
const written = (kind, label, since = '2026-12-02T02:00:00.000Z') => ({kind, label, since});
function fixed(home, {works = [], decisions = [], ...options} = {}) {
  return createDashboardTodayReader(home, {readWorks: () => works, readCards: () => [], readEntries: () => [],
    readDecisions: () => decisions, readHistory: () => [], listSessions: () => [], now: () => NOW, ...options});
}
// 한 번에 목록 창구와 라운드 창구의 waiting을 같이 본다(W11: 둘이 같아야 한다).
function waitings(works, decisions, project) {
  const home = tmp('fixed-home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  try {
    const read = fixed(home, {works, decisions});
    const items = Object.fromEntries(read(listUrl(project)).open.items.map(item => [item.key, item.waiting]));
    const windows = Object.fromEntries(works.map(work => [work.key, read.work(workUrl(work.key)).work.waiting]));
    return {items, windows};
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
}
const realRepo = tmp('fixed-repo');
const inRepo = (id, fields) => fakeWork(id, {repoPath: realRepo, ...fields});

test('W6 열린 결정이 걸린 업무는 user-answer(결정 제목·결정 시각)이고, 여럿이면 가장 오래된 것이다', () => {
  const links = [{key: 'app/exec-1', phase: 'implementation', round: 1}];
  const works = [inRepo('login', {executions: links}), inRepo('other')];
  const {items, windows} = waitings(works, [
    decision('d-new', {work: 'app/login', at: '2026-12-02T03:30:00.000Z'}),
    decision('d-old', {work: 'app/login', at: '2026-12-02T01:00:00.000Z', question: `${'긴'.repeat(130)}\n둘째 줄`}),
    decision('d-card', {card: 'app/exec-1', at: '2026-12-02T02:00:00.000Z'}),
    decision('d-answered', {work: 'app/other', status: 'answered'}),
    decision('d-to-agent', {work: 'app/other', to: 'app-감독', status: 'answered'}),
  ], realRepo);
  const expected = {kind: 'user-answer', label: `${'긴'.repeat(119)}…`, since: '2026-12-02T01:00:00.000Z'};
  assert.deepEqual(items['app/login'], expected);
  assert.deepEqual(windows['app/login'], expected);
  assert.equal(items['app/other'], null, '답이 끝난 결정은 기다림이 아니다');
  // 카드에 걸린 결정은 그 카드가 연결된 업무의 것이다(mine.decisions와 같은 연결).
  const cardOnly = waitings([works[0]], [decision('d-card', {card: 'app/exec-1'})], realRepo);
  assert.deepEqual(cardOnly.items['app/login'],
    {kind: 'user-answer', label: '질문 d-card?', since: '2026-12-02T03:00:00.000Z'});
});

test('W7 결정·적은 값이 없고 현재 차례가 @user이면 user-turn(내 차례, turnAt)이다. 옛 차례 기록은 아니다', () => {
  const turn = {turnOwner: '@user', turnAt: '2026-12-02T01:00:00.000Z'};
  const {items, windows} = waitings([inRepo('mine', turn), inRepo('agent', {turnOwner: 'app-작업자', turnAt: turn.turnAt}),
    inRepo('nostamp', {turnOwner: '@user'})], [], realRepo);
  const expected = {kind: 'user-turn', label: '내 차례', since: '2026-12-02T01:00:00.000Z'};
  assert.deepEqual(items['app/mine'], expected);
  assert.deepEqual(windows['app/mine'], expected);
  assert.equal(items['app/agent'], null);
  assert.equal(items['app/nostamp'], null, '차례 시각을 모르면 mine.turnWaits처럼 세지 않는다');
  // mine.turnWaits와 같은 업무 집합이다.
  const home = tmp('turn-home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const agent = inRepo('agent', {turnOwner: 'app-작업자', turnAt: turn.turnAt});
  const read = fixed(home, {works: [inRepo('mine', turn), agent]});
  const body = read(listUrl(realRepo));
  assert.deepEqual(body.mine.turnWaits.items.map(item => item.workKey), ['app/mine']);
  fs.rmSync(home, {recursive: true, force: true});
});

test('W8 겹치면 user-answer > 감독이 적은 값 > user-turn', () => {
  const turn = {turnOwner: '@user', turnAt: '2026-12-02T01:00:00.000Z'};
  const all = inRepo('all', {...turn, waiting: written('merge', 'PR #30 머지')});
  const both = inRepo('both', {...turn, waiting: written('deploy', '배포 대기')});
  const {items, windows} = waitings([all, both], [decision('d-1', {work: 'app/all'})], realRepo);
  assert.equal(items['app/all'].kind, 'user-answer');
  assert.equal(windows['app/all'].kind, 'user-answer');
  assert.deepEqual(items['app/both'], {kind: 'deploy', label: '배포 대기', since: '2026-12-02T02:00:00.000Z'});
  assert.deepEqual(windows['app/both'], items['app/both']);
});

test('W9 기다림이 하나도 없으면 waiting은 null이다(칸은 늘 있다)', () => {
  const {items, windows} = waitings([inRepo('quiet')], [], realRepo);
  assert.equal(items['app/quiet'], null);
  assert.equal(windows['app/quiet'], null);
  const home = tmp('quiet-home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const item = fixed(home, {works: [inRepo('quiet')]})(listUrl(realRepo)).open.items[0];
  assert.equal(Object.hasOwn(item, 'waiting'), true);
  fs.rmSync(home, {recursive: true, force: true});
});

// W10은 실제 서버의 ETag로 본다. 격리 홈의 임시 포트(운영 8790이 아님)에서 이 기계 주소(127.0.0.1)로만 부른다.
async function serve(home) {
  const server = createWallServer(() => { throw new Error('오늘 창구가 화면 수집을 불렀음'); },
    {home, warmAfterMs: 0, loadToday: createDashboardTodayReader(home, {listSessions: () => []})});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.notEqual(port, 8790);
  const call = (target, headers = {}) => new Promise((resolve, reject) => {
    const options = {host: '127.0.0.1', port, method: 'GET', path: target,
      headers: {host: `127.0.0.1:${port}`, ...headers}};
    const request = http.request(options, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.end();
  });
  return {call, close: () => server.close()};
}

test('W10 같은 자료로 두 번 조회하면 304이고, --waiting을 바꾼 뒤에는 새 ETag의 200이다(두 창구 모두)', async () => {
  const t = setup();
  const server = await serve(t.home);
  try {
    const targets = [`/api/dashboard/today?project=${encodeURIComponent(t.repo)}`,
      `/api/dashboard/today-work?work=${encodeURIComponent('repo/w1')}`];
    for (const target of targets) {
      const first = await server.call(target);
      assert.equal(first.status, 200, target);
      assert.equal((await server.call(target, {'if-none-match': first.headers.etag})).status, 304, target);
      const body = JSON.parse(first.text);
      assert.equal((body.work ?? body.open.items[0]).waiting, null, target);
    }
    const olds = [await server.call(targets[0]), await server.call(targets[1])];
    assert.equal(t.update('repo/w1', '--waiting', 'merge:PR #30 머지').status, 0);
    for (const [index, target] of targets.entries()) {
      const old = olds[index];
      const next = await server.call(target, {'if-none-match': old.headers.etag});
      assert.equal(next.status, 200, `${target}: 값이 바뀌었으므로 304가 아니다`);
      assert.notEqual(next.headers.etag, old.headers.etag, target);
      assert.equal((await server.call(target, {'if-none-match': next.headers.etag})).status, 304, target);
    }
    const body = JSON.parse((await server.call(targets[1])).text);
    assert.equal(body.work.waiting.label, 'PR #30 머지');
  } finally { server.close();t.done(); }
});

test('W11 라운드 창구 work.waiting은 목록 open.items의 waiting과 같다(적은 값·계산 값 모두)', () => {
  const turn = {turnOwner: '@user', turnAt: '2026-12-02T01:00:00.000Z'};
  const works = [inRepo('a', {waiting: written('verify', '운영 확인')}), inRepo('b', turn), inRepo('c'),
    inRepo('d', {executions: [{key: 'app/exec-d', phase: 'fix', round: 2}]})];
  const {items, windows} = waitings(works, [decision('d-1', {card: 'app/exec-d'})], realRepo);
  assert.deepEqual(windows, items);
  assert.deepEqual(Object.fromEntries(Object.entries(items).map(([key, value]) => [key, value?.kind ?? null])),
    {'app/a': 'verify', 'app/b': 'user-turn', 'app/c': null, 'app/d': 'user-answer'});
});

test('W12 칸이 생기기 전의 옛 업무와 모양이 틀린 기록은 오류 없이 null이다', () => {
  const bad = [written('foo', 'x'), written('user-answer', 'x'), written('merge', ''), written('merge', 'x', '어제'),
    'merge:PR', null, 7, {kind: 'merge'}];
  const works = [inRepo('old'), ...bad.map((waiting, index) => inRepo(`bad${index}`, {waiting}))];
  const {items, windows} = waitings(works, [], realRepo);
  for (const work of works) assert.equal(items[work.key], null, work.key);
  assert.deepEqual(windows, items);
  assert.equal(writtenWaiting(inRepo('x', {waiting: written('merge', 'ok')})).label, 'ok');
  assert.equal(writtenWaiting(null), null);
  // 손으로 길게 고친 글은 읽을 때 120자로 자른다.
  const long = waitings([inRepo('long', {waiting: written('merge', '나'.repeat(130))})], [], realRepo);
  assert.equal([...long.items['app/long'].label].length, 120);
});

test('W13 결정 목록을 못 읽으면 user-answer만 건너뛴다. 적은 값·user-turn은 그대로이고 응답은 성공이다', () => {
  const turn = {turnOwner: '@user', turnAt: '2026-12-02T01:00:00.000Z'};
  const works = [inRepo('w', {waiting: written('merge', 'PR #30 머지'), ...turn}), inRepo('t', turn)];
  const home = tmp('broken-home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  try {
    const read = fixed(home, {works, readDecisions: () => { throw new Error('결정 이력 손상'); }});
    const body = read(listUrl(realRepo));
    assert.equal(body.mine.decisions.count, null, '결정을 못 읽은 것은 그대로 모름이다');
    const byKey = Object.fromEntries(body.open.items.map(item => [item.key, item.waiting]));
    assert.deepEqual(byKey['app/w'], written('merge', 'PR #30 머지'));
    assert.deepEqual(byKey['app/t'], {kind: 'user-turn', label: '내 차례', since: turn.turnAt});
    assert.deepEqual(read.work(workUrl('app/w')).work.waiting, byKey['app/w']);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});

test('W14 열린 업무가 아니면(보류·완료) open.items에 없고, 라운드 창구의 waiting도 null이다', () => {
  const stale = {waiting: written('merge', '손으로 남은 값')};
  const works = [inRepo('open', stale), inRepo('held', {status: 'hold', ...stale}),
    inRepo('done', {status: 'done', ...stale})];
  const home = tmp('closed-home');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  try {
    const decisions = [decision('d-1', {work: 'app/held'}), decision('d-2', {work: 'app/done'})];
    const read = fixed(home, {works, decisions});
    const body = read(listUrl(realRepo));
    assert.deepEqual(body.open.items.map(item => item.key), ['app/open']);
    assert.equal(body.paused.count, 1);
    assert.equal(read.work(workUrl('app/held')).work.waiting, null);
    assert.equal(read.work(workUrl('app/done')).work.waiting, null);
    assert.equal(read.work(workUrl('app/open')).work.waiting.kind, 'merge');
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});

// W15: 라운드 창구 비용 — 같은 업무를 결정 20건·200건에서 다시 조회해도 훑는 결정 수는 그 업무의 결정 수뿐이다.
test('W15 라운드 창구 재조회는 그 업무의 결정만 훑는다(결정 총수 20건·200건 같음), 색인은 결정이 바뀔 때만 다시 만든다', () => {
  const turn = {turnOwner: 'app-작업자', turnAt: '2026-12-02T01:00:00.000Z'};
  const run = total => {
    const works = [inRepo('target', turn), inRepo('held', {status: 'hold'})];
    const decisions = [decision('d-t1', {work: 'app/target'}),
      decision('d-t2', {work: 'app/target', at: '2026-12-02T01:30:00.000Z'}),
      ...Array.from({length: total - 2}, (_, i) => decision(`d-o${i}`, {work: `app/other-${i}`}))];
    const home = tmp('cost-home');
    createDatabase(home);writeStorageMarker(home, 'sqlite');
    try {
      const read = fixed(home, {works, decisions});
      const info = () => {
        const {decisionIndexes, decisionScans} = read.info();
        return {decisionIndexes, decisionScans};
      };
      const first = read.work(workUrl('app/target'));
      const before = info();
      const again = read.work(workUrl('app/target'));
      const after = info();
      const {collectedAt: a, ...firstBody} = first;
      const {collectedAt: b, ...againBody} = again;
      assert.deepEqual(againBody, firstBody, '같은 자료의 재조회는 같은 본문(304가 나오는 조건)');
      assert.equal(first.work.waiting.kind, 'user-answer');
      assert.equal(first.work.waiting.since, '2026-12-02T01:30:00.000Z', '여럿이면 가장 오래된 결정');
      // 열린 업무가 아니면 결정을 훑지 않는다.
      const mid = info();
      assert.equal(read.work(workUrl('app/held')).work.waiting, null);
      return {scans: after.decisionScans - before.decisionScans,
        rebuilt: after.decisionIndexes - before.decisionIndexes,
        held: info().decisionScans - mid.decisionScans, firstBuilt: before.decisionIndexes};
    } finally { fs.rmSync(home, {recursive: true, force: true}); }
  };
  const small = run(20), large = run(200);
  assert.deepEqual(small, {scans: 2, rebuilt: 0, held: 0, firstBuilt: 1});
  assert.deepEqual(large, small, '결정 총수가 10배여도 재조회가 훑는 결정 수와 색인 재구성 수는 같다');
});

test('W15 결정 목록이 바뀌면 색인을 갈아 끼우고 새 결정이 바로 보인다(실제 결정 저장소)', () => {
  const t = setup();
  try {
    const read = t.reader();
    const waiting = () => read.work(workUrl('repo/w1')).work.waiting;
    assert.equal(waiting(), null);
    assert.equal(read.info().decisionIndexes, 1);
    assert.equal(waiting(), null);
    assert.equal(read.info().decisionIndexes, 1, '결정이 그대로면 색인을 다시 만들지 않는다');
    new DecisionStore(t.home, {notify: () => ({delivered: true})}).request(null,
      {chat: true, work: 'repo/w1', question: '적용할까요?', options: ['적용', '보류'], recommendation: '적용', reason: '이유'},
      'test-슈퍼감독');
    assert.equal(waiting().kind, 'user-answer');
    assert.equal(waiting().label, '적용할까요?');
    assert.equal(read.info().decisionIndexes, 2, '결정이 바뀌면 색인을 한 번 갈아 끼운다');
    assert.equal(waiting().kind, 'user-answer');
    assert.equal(read.info().decisionIndexes, 2);
  } finally { t.done(); }
});

test('W15 보류·완료 업무의 상세는 색인을 만들지도 바꾸지도 않는다(첫 조회·결정이 바뀐 뒤 조회 모두)', () => {
  const t = setup(['repo/w1', 'repo/w2']);
  try {
    assert.equal(t.update('repo/w2', '--status', 'hold').status, 0);
    const read = t.reader();
    const info = () => {
      const {decisionIndexes, decisionScans} = read.info();
      return [decisionIndexes, decisionScans];
    };
    assert.equal(read.work(workUrl('repo/w2')).work.waiting, null);
    assert.deepEqual(info(), [0, 0], '보류 업무의 첫 조회: 색인 구성 0회, 훑은 결정 0건');
    new DecisionStore(t.home, {notify: () => ({delivered: true})}).request(null,
      {chat: true, work: 'repo/w1', question: '적용할까요?', options: ['적용', '보류'], recommendation: '적용', reason: '이유'},
      'test-슈퍼감독');
    assert.equal(read.work(workUrl('repo/w2')).work.waiting, null);
    assert.deepEqual(info(), [0, 0], '결정이 바뀐 뒤에도 보류 업무 조회는 색인을 만들지 않는다');
    t.update('repo/w2', '--status', 'open');
    assert.equal(t.close('cancel', 'repo/w2').status, 0);
    assert.equal(read.work(workUrl('repo/w2')).work.waiting, null);
    assert.deepEqual(info(), [0, 0], '취소한 업무도 같다');
    // 열린 업무를 보면 그때 색인을 한 번 만든다.
    assert.equal(read.work(workUrl('repo/w1')).work.waiting.kind, 'user-answer');
    assert.deepEqual(info(), [1, 1]);
  } finally { t.done(); }
});
