// 12-25 F08: 대시보드에서 업무를 바꿔도 CLI(`kadan work`)처럼 디스코드 업무 글의 상태 메시지가 맞춰지고, 끝난 업무 글은
// 보관된다. 실제 대시보드 서버와 가짜 디스코드 서버(127.0.0.1 임의 포트)만 쓴다 — 실제 디스코드로는 나가지 않는다.
import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {createWallServer} from '../src/wall.mjs';
import {readThreads} from '../src/notify-threads.mjs';
import {NOTIFY_LOG_FILE} from '../src/user-notify.mjs';
import {WorkStore} from '../src/work-store.mjs';

const helper = fileURLToPath(new URL('./helpers/fake-forum-bot.mjs', import.meta.url));
const BOT_TOKEN = 'FAKE-BOT-TOKEN-zz99', HOOK_TOKEN = 'HOOKTOKEN', WORK = 'kadan/work-x';
const savedEnv = {...process.env}, children = [], servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  await Promise.all(children.splice(0).map(child => stopChild(child)));
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});
process.on('exit', () => { for (const child of children) child.kill('SIGKILL'); });

async function until(check, label) {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await sleep(50);
  }
  assert.fail(`20초 안에 일어나지 않음: ${label}`);
}

// discord: false면 디스코드 설정이 없는 기계다.
async function world({discord = true, ...options} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-status-')), home = path.join(dir, 'home');
  const logFile = path.join(dir, 'requests.jsonl'), store = new WorkStore(home);
  fs.mkdirSync(home, {recursive: true});
  store.create({key: WORK, title: '글 맞추기', goal: '목표', scope: '범위', acceptance: '조건', owner: 'demo-감독',
    repoPath: os.tmpdir()});
  process.env.KADAN_NOTIFY = '';
  if (discord) {
    const child = spawn(process.execPath, [helper, logFile, JSON.stringify({token: BOT_TOKEN, ...options})],
      {stdio: ['ignore', 'pipe', 'inherit']});
    children.push(child);
    const port = await new Promise(resolve => child.stdout.once('data',
      data => resolve(Number(String(data).match(/PORT (\d+)/)[1]))));
    const envFile = path.join(dir, 'secret.env'), botFile = path.join(dir, 'bot.env');
    fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/${HOOK_TOKEN}\n`
      + `DISCORD_USER_ID=424242424242\nDISCORD_WEBHOOK_URL_KADAN=http://127.0.0.1:${port}/api/webhooks/333/${HOOK_TOKEN}\n`,
    {mode: 0o600});
    fs.writeFileSync(botFile, `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`, {mode: 0o600});
    Object.assign(process.env, {KADAN_NOTIFY_ENV_FILE: envFile, KADAN_SECRET_DISCORD_BOT_FILE: botFile,
      KADAN_DISCORD_API_BASE: `http://127.0.0.1:${port}`});
  }
  const server = createWallServer(() => { throw new Error('화면 수집 없음'); }, {home, warmAfterMs: 0});
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {token} = await (await fetch(`${base}/api/dashboard/session`)).json();
  const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
  const post = async (action, fields = {}, {json = true} = {}) => {
    const response = await fetch(`${base}/works/${action}`, {method: 'POST', redirect: 'manual',
      headers: {origin: base, 'content-type': 'application/x-www-form-urlencoded', ...(json ? {accept: 'application/json'} : {})},
      body: new URLSearchParams({token, key: `work:${WORK}`, revision: String(store.get(WORK).revision), note: '시험', ...fields})});
    const text = await response.text();
    return {status: response.status, location: response.headers.get('location'), body: json ? JSON.parse(text) : text};
  };
  return {home, store, post, requests: () => lines(logFile), log: () => lines(path.join(home, NOTIFY_LOG_FILE)),
    logText: () => fs.readFileSync(path.join(home, NOTIFY_LOG_FILE), 'utf8'), record: () => readThreads(home)[WORK]};
}
// 끝나지 않은 실행이 있으면 업무를 마감할 수 없다. 만든 실행을 끝낸다.
function finishExecutions(home, store) {
  const cards = new CardStore(home);
  for (const {key} of store.get(WORK).executions) {
    cards.update(key, {status: 'done'}, {revision: cards.get(key).revision, by: '사람', note: '실행 종료'});
  }
}
const statusLines = w => w.log().filter(line => line.kind === 'status');

test('F08 대시보드 update·execute·complete·reopen·cancel 뒤 업무 글 상태가 맞춰지고 끝난 글은 보관된다', async () => {
  const w = await world();
  // 한 단계의 디스코드 요청이 끝난 뒤(상태 기록 줄) 다음 저장으로 간다. 돌려주는 값은 그 단계의 요청들이다.
  const step = async (action, fields) => {
    const before = w.requests().length, logged = statusLines(w).length;
    assert.equal((await w.post(action, fields)).status, 200, action);
    await until(() => statusLines(w).length > logged, `${action} 뒤 상태 메시지 갱신`);
    return w.requests().slice(before).map(row => ({where: row.url.startsWith('/channels/') ? '글' : '메시지',
      method: row.method, body: JSON.parse(row.body)}));
  };
  const [first] = await step('update', {progress: '20개 처리'});
  assert.match(first.body.content, /상태: 열림/, '열린 업무의 첫 상태 글');
  const [edit] = await step('execute', {title: '구현', body: '# 이번 실행\n지시', phase: 'implementation', round: '1'});
  assert.match(edit.body.content, /구현 1라운드/);
  finishExecutions(w.home, w.store);
  const archived = {where: '글', method: 'PATCH', body: {archived: true}};
  const done = await step('complete', {result: '확인'});
  assert.match(done[0].body.content, /상태: 완료/);
  assert.deepEqual(done.slice(1), [archived], '상태를 고친 뒤 글을 보관한다');
  assert.equal(w.record().archived, true);
  const reopened = await step('reopen');
  assert.deepEqual(reopened[0], {where: '글', method: 'PATCH', body: {archived: false}});
  assert.match(reopened[1].body.content, /상태: 열림/);
  assert.equal(w.record().archived, false);
  const cancelled = await step('cancel', {result: '그만둠'});
  assert.match(cancelled[0].body.content, /상태: 취소/);
  assert.deepEqual(cancelled.slice(1), [archived]);
});

test('F08 디스코드가 느려도 저장 응답은 기다리지 않는다', async () => {
  const w = await world({editDelayMs: 3000});
  await w.post('update', {progress: '첫 글'});
  await until(() => statusLines(w).length === 1, '첫 상태 글');
  const out = await w.post('complete', {result: '확인'});
  // 고치기 응답이 3초 뒤에 오므로, 저장 응답이 왔을 때 상태 기록이 아직 없으면 기다리지 않은 것이다.
  assert.equal(statusLines(w).length, 1, '저장 응답이 디스코드 결과보다 먼저 온다');
  assert.equal(out.status, 200);
  await until(() => w.record().archived, '느린 갱신 뒤 보관');
});

test('F08 디스코드 설정이 없거나 실패해도 저장 응답(200·303)은 같고, 실패는 비밀값 없이 기록에 남는다', async () => {
  const shape = async w => {
    const json = await w.post('update', {progress: '하나'}), form = await w.post('update', {progress: '둘'}, {json: false});
    return {json, form};
  };
  const none = await shape(await world({discord: false}));
  assert.deepEqual(none, {
    json: {status: 200, location: null, body: {location: '/?collection=work&card=work%3Akadan%2Fwork-x&detail=1#detail',
      result: {key: `work:${WORK}`, revision: 2}}},
    form: {status: 303, location: '/?collection=work&card=work%3Akadan%2Fwork-x&detail=1#detail', body: ''}});
  const w = await world({failEditStatus: 403});
  assert.deepEqual(await shape(w), none);
  await until(() => statusLines(w).some(line => line.outcome === 'failed' && line.status === 403), '실패 기록');
  assert.ok(!w.logText().includes(HOOK_TOKEN) && !w.logText().includes(BOT_TOKEN));
});

// 처리 함수에 직접 넣어, 어떤 저장이 갱신을 부르는지만 센다(자식 프로세스 없음).
test('F08 갱신은 CLI와 같은 다섯 동작이 저장된 뒤에만 부르고, 부르기 실패가 응답을 바꾸지 않는다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-status-')), store = new WorkStore(home), calls = [];
  store.create({key: WORK, title: '글 맞추기', goal: '목표', scope: '범위', acceptance: '조건', owner: 'demo-감독',
    repoPath: os.tmpdir()});
  let ended = false;
  const handler = createCenterHandler(home, {refreshStatus: (...args) => {
    calls.push(args);assert.equal(ended, true, '응답을 끝낸 뒤에 부른다');throw new Error('띄우기 실패');
  }});
  const post = async (action, fields = {}) => {
    ended = false;
    const request = Readable.from([Buffer.from(new URLSearchParams({token: handler.token, key: `work:${WORK}`,
      revision: String(store.get(WORK).revision), note: '시험', ...fields}).toString())]);
    Object.assign(request, {method: 'POST', headers: {accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded'}});
    const heads = [];
    await handler.handle(request, {writeHead: status => heads.push(status), end: () => { ended = true; }},
      new URL(`http://127.0.0.1/works/${action}`));
    return heads;
  };
  const execute = {title: '구현', body: '# 이번 실행\n지시', phase: 'implementation', round: '1'};
  for (const [action, fields] of [['update', {progress: '하나'}], ['execute', execute], ['complete', {result: '확인'}],
    ['reopen'], ['cancel', {result: '그만둠'}]]) {
    calls.length = 0;
    assert.deepEqual(await post(action, fields), [200], action);
    assert.deepEqual(calls, [[home, WORK]], action);
    if (action === 'execute') finishExecutions(home, store);
  }
  calls.length = 0;
  assert.deepEqual(await post('update', {progress: '셋', revision: '1'}), [409], '저장이 거절되면 부르지 않는다');
  assert.deepEqual(await post('create', {key: 'kadan/work-y', title: '새 업무', goal: '목표', scope: '범위',
    acceptance: '조건', owner: 'demo-감독', repoPath: os.tmpdir()}), [200]);
  assert.deepEqual(calls, [], 'create는 CLI처럼 부르지 않는다');
});

test('F08 갱신 자식의 비정상 종료·시간 초과·설정 오류는 명령줄과 비밀값 없이 한 줄로 남는다', async () => {
  const {refreshWorkStatusInBackground} = await import('../src/work-status-refresh.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-status-')), home = path.join(dir, '비밀-홈');
  const script = (name, code) => { const file = path.join(dir, name);fs.writeFileSync(file, code);return file; };
  const run = options => new Promise(resolve => refreshWorkStatusInBackground(home, WORK, {env: {...process.env, KADAN_NOTIFY: ''},
    ...options, log: resolve}));
  const address = `http://127.0.0.1:9/api/webhooks/1/${HOOK_TOKEN}`;
  const cases = [
    [{file: script('exit.mjs', `process.stderr.write(${JSON.stringify(`보내기 실패 ${address}\n`)});process.exitCode = 3;`)}, /종료 코드 3.*보내기 실패/],
    [{file: script('hang.mjs', 'setInterval(() => {}, 1000);'), timeout: 300}, /시간 초과/],
    [{file: path.join(dir, '없는-파일.mjs')}, /종료 코드 1/],
  ];
  for (const [options, expected] of cases) {
    const line = await run(options);
    assert.match(line, expected);
    assert.match(line, /kadan\/work-x/);
    assert.ok(!line.includes('\n') && !line.includes(HOOK_TOKEN) && !line.includes(home), line);
  }
  // TODO-996: 홈이 빈 글이어도 가릴 것이 없을 뿐, 글자 사이에 [홈]이 끼지 않는다.
  const plain = {file: script('plain.mjs', "process.stderr.write('보내기 실패\\n');process.exitCode = 3;")};
  const bare = await new Promise(resolve => refreshWorkStatusInBackground('', WORK,
    {env: {...process.env, KADAN_NOTIFY: ''}, ...plain, log: resolve}));
  assert.equal(bare, `업무 글 상태 갱신 실패(${WORK}): 종료 코드 3 — 보내기 실패`);
  // 설정 오류는 notify-log에 남지 않으므로 진짜 자식이 부모에게 알린다. 글 장부를 폴더로 바꿔 읽기를 실패시킨다.
  const w = await world();
  fs.mkdirSync(path.join(w.home, 'notify-threads.json'));
  const line = await new Promise(resolve => refreshWorkStatusInBackground(w.home, WORK, {log: resolve}));
  assert.match(line, /종료 코드 1 — /);
  assert.ok(!line.includes(w.home) && !line.includes(HOOK_TOKEN), line);
  // 알림을 끈 실행은 자식을 띄우지 않는다.
  let started = null;
  refreshWorkStatusInBackground(home, WORK, {env: {KADAN_NOTIFY: 'off'}, file: path.join(dir, '없는-파일.mjs'), log: line => { started = line; }});
  await sleep(300);
  assert.equal(started, null);
});
