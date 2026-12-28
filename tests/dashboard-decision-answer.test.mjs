// 12-26 F09: 대시보드에서 결정에 답해도 디스코드 알림이 끝날 때까지 서버가 멈추지 않는다. 알림은 자식 프로세스가 보낸다.
// 실제 대시보드 서버(별도 프로세스)와 가짜 디스코드 서버(127.0.0.1 임의 포트)·가짜 osascript만 쓴다 — 실제 알림은 나가지 않는다.
import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {stopChild} from './helpers/child-cleanup.mjs';
import {probeDuring, startWall} from './helpers/wall-probe.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {DecisionStore, decisionCommand} from '../src/decisions.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {NOTIFY_LOG_FILE, resetDiscordBlock} from '../src/user-notify.mjs';

const bot = fileURLToPath(new URL('./helpers/fake-forum-bot.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const BOT_TOKEN = 'FAKE-BOT-TOKEN-zz99', HOOK_TOKEN = 'HOOKTOKEN', SUPER = '시험-슈퍼감독';
const REMOTE_TOKEN = 'a'.repeat(64);
const savedEnv = {...process.env}, children = [];
afterEach(async () => {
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
const question = (n = 1) => ({question: `분리할까요 ${n}?`, options: ['분리', '유지'], recommendation: '분리',
  reason: '이유\n- 결과 파일: /repo/card-a/result.md'});

// 디스코드 설정이 있는 기계 흉내. osFails면 맥 알림(가짜 osascript)도 실패한다.
async function world({osFails = false, ...options} = {}) {
  resetDiscordBlock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-answer-')), home = path.join(dir, 'home');
  const logFile = path.join(dir, 'requests.jsonl'), bin = path.join(dir, 'bin'), osLog = path.join(dir, 'osascript.log');
  fs.mkdirSync(home);fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\necho called >> '${osLog}'\nexit ${osFails ? 1 : 0}\n`, {mode: 0o755});
  new CardStore(home).create({repo: 'kadan', id: 'card-a', repoPath: dir, body: '# 테스트'});
  const child = spawn(process.execPath, [bot, logFile, JSON.stringify({token: BOT_TOKEN, ...options})],
    {stdio: ['ignore', 'pipe', 'inherit']});
  children.push(child);
  const port = await new Promise(resolve => child.stdout.once('data',
    data => resolve(Number(String(data).match(/PORT (\d+)/)[1]))));
  const envFile = path.join(dir, 'secret.env');
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/${HOOK_TOKEN}\n`
    + `DISCORD_USER_ID=424242424242\nDISCORD_WEBHOOK_URL_KADAN=http://127.0.0.1:${port}/api/webhooks/333/${HOOK_TOKEN}\n`,
  {mode: 0o600});
  Object.assign(process.env, {KADAN_NOTIFY: '', KADAN_NOTIFY_ENV_FILE: envFile, PATH: `${bin}:${process.env.PATH}`,
    KADAN_DISCORD_API_BASE: `http://127.0.0.1:${port}`, KADAN_HOME: home});
  const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
  const store = new DecisionStore(home, {notify: () => {}});
  return {dir, home, envFile, store, requests: () => lines(logFile), osCalls: () => fs.existsSync(osLog),
    log: () => lines(path.join(home, NOTIFY_LOG_FILE)).filter(line => line.kind === 'decision-answer'),
    logText: () => fs.readFileSync(path.join(home, NOTIFY_LOG_FILE), 'utf8')};
}
async function wall(w) {
  const server = await startWall(w.home);children.push(server.child);
  const {token} = await (await fetch(`${server.base}/api/dashboard/session`)).json();
  return {...server, answer: async (d, fields = {}) => {
    const response = await fetch(`${server.base}/decisions/answer`, {method: 'POST',
      headers: {origin: server.base, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({token, id: d.id, revision: String(d.revision), choice: '분리', ...fields})});
    return {status: response.status, text: await response.text()};
  }};
}

for (const [name, editDelayMs] of [['2.5초 늦어도', 2500], ['답하지 않아도', 600_000]]) {
  test(`F09 웹훅이 ${name} 결정 답 응답과 다른 조회는 기다리지 않고, 알림은 뒤에서 나간다`, async () => {
    const w = await world({editDelayMs}), d = w.store.request('kadan/card-a', question(), SUPER);
    const asked = w.requests().length;
    assert.ok(asked > 0, '결정 요청 글이 가짜 디스코드에 있다');
    const server = await wall(w);
    assert.notEqual(server.port, 8790);
    let pendingAtResponse = null, answeredMs = 0;
    const out = await probeDuring(server.base, async () => {
      const at = performance.now(), response = await server.answer(d);
      answeredMs = performance.now() - at;pendingAtResponse = w.log().length === 0;
      await until(() => w.log().length, '알림 결과 기록');
      return response;
    });
    console.log(`# F09 웹훅 ${name}: 답 응답 ${Math.round(answeredMs)}ms, 알림까지 ${Math.round(out.ms)}ms, `
      + `그동안 가벼운 조회 최장 ${Math.round(out.longest)}ms (${out.probes}회)`);
    assert.equal(out.value.status, 200, out.value.text);
    assert.equal(pendingAtResponse, true, '저장 응답이 디스코드 결과보다 먼저 온다');
    assert.ok(out.probes >= 20, `알림이 도는 ${out.ms}ms 동안 조회 ${out.probes}번, 최장 ${out.longest}ms`);
    // 요청 안에서 끝나는 것: 답·결정 기록(revision 1 → 답 2 → 통지 결과 3).
    const result = JSON.parse(out.value.text).result, saved = w.store.get(d.id);
    assert.deepEqual(result, saved);
    assert.equal(saved.revision, 3);assert.equal(saved.answer.choice, '분리');
    assert.deepEqual(saved.delivery, {status: 'sent', role: SUPER});
    // 뒤에서 나간 것: 원래 요청 메시지를 한 번 고친다.
    const edits = w.requests().slice(asked).filter(row => row.method === 'PATCH');
    assert.equal(edits.length, 1);
    assert.match(JSON.parse(edits[0].body).content, /^✅ 해결됨 — 답변: 분리/);
    assert.equal(w.log()[0].outcome, editDelayMs > 10_000 ? 'uncertain' : 'sent');
    // 같은 답을 다시 보내도 기록과 알림이 늘지 않는다.
    assert.equal((await server.answer(d)).status, 200);
    await sleep(700);
    assert.equal(w.store.get(d.id).revision, 3);assert.equal(w.log().length, 1);
  });
}

test('F09 웹훅·설정 오류는 비밀값 없이 notify-log에 남고 맥 알림으로 내려간다', async () => {
  const w = await world({failEditStatus: 403});
  const first = w.store.request('kadan/card-a', question(1), SUPER), second = w.store.request('kadan/card-a', question(2), SUPER);
  const server = await wall(w);
  assert.equal((await server.answer(first)).status, 200);
  await until(() => w.log().some(line => line.outcome === 'failed' && line.status === 403), '웹훅 오류 기록');
  await until(w.osCalls, '맥 알림');
  fs.writeFileSync(w.envFile, 'DISCORD_USER_ID=424242424242\n', {mode: 0o600}); // 웹훅 주소가 빠진 설정
  assert.equal((await server.answer(second)).status, 200);
  await until(() => w.log().some(line => line.outcome === 'config-error'), '설정 오류 기록');
  assert.ok(!w.logText().includes(HOOK_TOKEN) && !w.logText().includes('424242424242'));
});

// 처리 함수에 직접 넣어, 어떤 답이 알림을 부르는지만 센다(자식 프로세스 없음).
test('F09 알림은 새로 답한 결정마다 한 번만 부르고 로컬·원격이 같다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dash-answer-')), calls = [], notices = [];
  new CardStore(home).create({repo: 'kadan', id: 'card-a', repoPath: home, body: '# 테스트'});
  appendLedger({kind: 'start', role: SUPER, session: `kadan-${SUPER}`, panePid: 1}, home); // 원 질문 감독은 아는 역할이어야 한다
  let onNotify = () => {};
  const notify = (role, message) => { notices.push({role, message});return onNotify(role); };
  const store = new DecisionStore(home, {notify, userNotify: () => null});
  const handler = createCenterHandler(home, {notify, announceAnswer: (...args) => { calls.push(args); }});
  const post = async (d, fields = {}, remote = false) => {
    const request = Readable.from([Buffer.from(new URLSearchParams({token: remote ? REMOTE_TOKEN : handler.token, id: d.id,
      revision: String(d.revision), choice: '분리', ...fields}).toString())]);
    Object.assign(request, {method: 'POST', headers: {accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded'}}, remote ? {kadanRemote: true, kadanDecisionToken: REMOTE_TOKEN,
      kadanAnswerAudit: {email: 'a@example.com', sub: 's', iat: 1, exp: 2, ip: '203.0.113.7', ipTrusted: false}} : {});
    const out = {};
    await handler.handle(request, {writeHead: status => { out.status = status; }, end: text => { out.text = text; }},
      new URL('http://127.0.0.1/decisions/answer'));
    return out;
  };
  const announced = () => calls.splice(0).map(([at, d]) => {
    assert.equal(at, home);assert.equal(d.status, 'answered');return d.id;
  });
  for (const [n, remote] of [[1, false], [2, true]]) {
    const d = store.request('kadan/card-a', {...question(n), replyTo: SUPER}, SUPER);
    const out = await post(d, {}, remote), result = JSON.parse(out.text).result, saved = store.get(d.id);
    assert.equal(out.status, 200);assert.deepEqual(announced(), [d.id], remote ? '원격' : '로컬');
    assert.equal(saved.revision, 3);assert.deepEqual(saved.replyDelivery, {status: 'sent', role: SUPER});
    assert.equal(result.answer.remote, undefined, '감사 필드는 응답에 없다');
    assert.equal(saved.answer.remote?.sub, remote ? 's' : undefined, '감사 필드는 저장에 있다');
    assert.equal((await post(d, {}, remote)).status, 200);assert.deepEqual(announced(), [], '같은 답 재호출');
    assert.equal((await post(d, {choice: '유지'}, remote)).status, 409);assert.deepEqual(announced(), [], '거절된 답');
  }
  // 요청자 우편이 실패해도 알림은 나가고 실패가 결정 기록에 남는다.
  const failed = store.request('kadan/card-a', question(3), SUPER);
  onNotify = () => { throw new Error('전달 실패'); };
  assert.equal((await post(failed)).status, 200);assert.deepEqual(announced(), [failed.id]);
  assert.equal(store.get(failed.id).delivery.status, 'failed');
  // 우편을 보내는 사이 결정이 바뀌면 지금처럼 요청이 오류로 끝난다. 답은 이미 저장됐으므로 알림도 지금처럼 나간다.
  const raced = store.request('kadan/card-a', question(4), SUPER);
  onNotify = () => { const now = store.get(raced.id);store.write({...now, revision: now.revision + 1}); };
  const out = await post(raced);
  assert.equal(out.status, 409);assert.match(out.text, /통지 이후 결정 변경/);
  assert.deepEqual(announced(), [raced.id]);
  assert.equal(notices.length, 4, '새로 답한 4건만 요청자에게 한 번씩 보낸다');
});

test('F09 명령줄·디스코드 다리의 답은 지금처럼 알림까지 끝내고 돌아온다', async () => {
  const w = await world(), d = w.store.request('kadan/card-a', question(), SUPER);
  const run = spawnSync(process.execPath, [cli, 'decision', 'answer', d.id, '--revision', '1', '--choice', '분리'],
    {encoding: 'utf8', env: process.env});
  assert.equal(run.status, 0, run.stderr);
  assert.equal(w.log().length, 1, '명령이 끝났을 때 알림 결과가 이미 있다');
  assert.equal(JSON.parse(run.stdout).revision, 3);
  const calls = [], again = w.store.request('kadan/card-a', question(2), SUPER);
  decisionCommand(['answer', again.id], {revision: 1, choice: '유지'},
    {home: w.home, by: '사람', notify: () => {}, userNotify: (_message, opts) => { calls.push(opts.key); }});
  assert.deepEqual(calls, [`decision:${again.id}:answer`]);
});

test('F09 알림 자식이 결과를 남기지 못하면 명령줄·비밀값 없이 한 줄로 알린다', async () => {
  const {announceAnswerInBackground} = await import('../src/decision-answer-notice.mjs');
  const w = await world({osFails: true, failEditStatus: 403}), d = w.store.request('kadan/card-a', question(), SUPER);
  const script = (name, code) => { const file = path.join(w.dir, name);fs.writeFileSync(file, code);return file; };
  const run = (decision, options = {}) => new Promise(resolve =>
    announceAnswerInBackground(w.home, decision, {...options, log: resolve}));
  const address = `http://127.0.0.1:9/api/webhooks/1/${HOOK_TOKEN}`;
  const answered = decisionCommand(['answer', d.id], {revision: 1, choice: '분리'},
    {home: w.home, by: '사람', notify: () => {}, userNotify: () => null});
  for (const [decision, options, expected] of [
    [d, {file: script('exit.mjs', `process.stderr.write(${JSON.stringify(`보내기 실패 ${address}\n`)});process.exitCode = 3;`)},
      /종료 코드 3.*보내기 실패/],
    [d, {file: script('hang.mjs', 'setInterval(() => {}, 1000);'), timeout: 300}, /시간 초과/],
    [d, {file: path.join(w.dir, '없는-파일.mjs')}, /종료 코드 1/],
    [{...d, id: '00000000-0000-4000-8000-000000000000'}, {}, /결정 요청 없음/], // 진짜 자식: 결정을 못 읽음
    [answered, {}, /시스템 알림 실패\(종료 코드 1\)/], // 진짜 자식: 디스코드도 맥 알림도 실패
  ]) {
    const line = await run(decision, options);
    assert.match(line, expected);
    assert.ok(line.includes(decision.id.slice(0, 8)), line);
    assert.ok(!line.includes('\n') && !line.includes(HOOK_TOKEN) && !line.includes(w.home), line);
  }
  assert.ok(w.log().some(line => line.outcome === 'failed' && line.status === 403));
  // 알림을 끈 실행과 채팅 결정은 자식을 띄우지 않는다.
  let started = null;
  const missing = {file: path.join(w.dir, '없는-파일.mjs'), log: line => { started = line; }};
  announceAnswerInBackground(w.home, d, {...missing, env: {KADAN_NOTIFY: 'off'}});
  announceAnswerInBackground(w.home, {...d, card: null, chat: true}, missing);
  await sleep(300);
  assert.equal(started, null);
});
