import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stopChild} from './helpers/child-cleanup.mjs';
import {Mailbox, SECRETARY} from '../src/mailbox.mjs';
import {NOTIFY_LOG_FILE} from '../src/user-notify.mjs';

// 2026-12-24 사고: 임시 홈으로 돌린 감시기의 가짜 경보 사본이 운영 비서 우편함(~/.kadan)에 들어갔다.
// 기본 홈 유출은 가짜 HOME의 `.kadan`이 생겼는지로만 본다. 진짜 ~/.kadan은 보지 않는다.
const here = path.dirname(fileURLToPath(new URL(import.meta.url)));
const realHome = os.userInfo().homedir;

function fakeUser(t) {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-alert-leak-'));
  t.after(() => fs.rmSync(user, {recursive: true, force: true}));
  assert.notEqual(fs.realpathSync(user), fs.realpathSync(realHome));
  // 실제 맥 알림이 뜨지 않게 가짜 osascript를 앞에 둔다(자식은 KADAN_NOTIFY=off 없이 돈다).
  const bin = path.join(user, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'osascript'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return {user, live: path.join(user, '.kadan'), PATH: `${bin}${path.delimiter}${process.env.PATH}`};
}

test('임시 홈으로 감시 순회를 돌려 경보를 내면 비서 사본·알림 기록은 그 홈에만 생기고 기본 홈에는 아무것도 없다', async t => {
  const {user, live, PATH} = fakeUser(t);
  const home = path.join(user, 'watch-home'), requests = path.join(user, 'requests.jsonl');
  fs.mkdirSync(home);
  const webhook = spawn(process.execPath, [path.join(here, 'helpers/fake-webhook.mjs'), requests,
    JSON.stringify([{status: 200, body: {id: 'M1', channel_id: 'C1'}}])], {stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => stopChild(webhook));
  const port = await new Promise(resolve => webhook.stdout.once('data', d => resolve(String(d).match(/PORT (\d+)/)[1])));
  const envFile = path.join(user, 'secret.env');
  fs.writeFileSync(envFile, `DISCORD_WEBHOOK_URL=http://127.0.0.1:${port}/api/webhooks/111/FAKETOKEN-abc123\nDISCORD_USER_ID="424242424242"\n`, {mode: 0o600});
  // 시험 표시와 KADAN_HOME을 넣지 않는다: 저장 관문이 막아 준 것이 아니라 알림이 받은 home을 쓴 것임을 보인다.
  const child = spawnSync(process.execPath, [path.join(here, 'helpers/alert-home-leak-child.mjs'), home],
    {env: {PATH, HOME: user, TMPDIR: user, KADAN_NOTIFY_ENV_FILE: envFile}, encoding: 'utf8', timeout: 60_000});
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(live), false, `기본 홈에 파일이 생겼다: ${fs.existsSync(live) ? fs.readdirSync(live) : ''}`);
  const log = fs.readFileSync(path.join(home, NOTIFY_LOG_FILE), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const kinds = new Set(log.map(e => e.kind));
  for (const kind of ['alert', 'alert-update', 'alert-resolved', 'revive'])
    assert.ok(kinds.has(kind), `${kind} 알림이 났다: ${[...kinds]}`);
  assert.ok(log.some(e => e.key?.startsWith('alert:machine:memory:')), '기기 메모리 알림이 났다');
  assert.ok(log.some(e => e.key?.endsWith(':겹알림')), '겹알림이 났다');
  // 사본 대상은 순회의 죽음 경보·직접 전송·묶음 전송 3건이다(프로세스·기기 메모리·겹알림·고치기·해결·되살리기는 아니다).
  const mailbox = new Mailbox(home, SECRETARY);
  const bodies = mailbox.list({all: true}).map(letter => mailbox.read(letter.mailId).body);
  assert.equal(bodies.length, 3, bodies.join('\n---\n'));
  for (const text of [/solo-worker/, /직접 전송/, /묶음 전송/]) assert.equal(bodies.filter(b => text.test(b)).length, 1, String(text));
});

test('실행기: KADAN_HOME이 없거나 기본 홈이면 실행별 임시 홈으로 고정하고, 따로 준 홈은 그대로 둔다', t => {
  const {user, live, PATH} = fakeUser(t);
  const info = path.join(user, 'info.json'), file = path.join(user, 'fake.test.mjs');
  // 홈을 스스로 정하지 않은 시험이 시험 표시까지 지운 자식을 띄워 원장에 쓴다.
  fs.writeFileSync(file, `import test from 'node:test';import fs from 'node:fs';import {spawnSync} from 'node:child_process';
test('fake', () => {
  const env = {...process.env}; delete env.NODE_TEST_CONTEXT; delete env.KADAN_TEST_RUN;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(
    `import {appendLedger, ledgerHome} from ${JSON.stringify(path.join(here, '../src/ledger.mjs'))};
     appendLedger({kind:'plan', board:'guard', taskId:'guard-1', by:'시험'}); console.log(ledgerHome());`)}], {env, encoding: 'utf8'});
  fs.writeFileSync(${JSON.stringify(info)}, JSON.stringify({status: r.status, stderr: r.stderr, home: r.stdout.trim(), tmp: process.env.TMPDIR}));
});`);
  const run = KADAN_HOME => {
    const env = {...process.env, PATH, HOME: user};
    delete env.NODE_TEST_CONTEXT; delete env.KADAN_HOME;
    const result = spawnSync(process.execPath, [path.join(here, 'run.mjs'), file],
      {env: {...env, ...(KADAN_HOME ? {KADAN_HOME} : {})}, encoding: 'utf8', timeout: 60_000});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const seen = JSON.parse(fs.readFileSync(info, 'utf8'));
    assert.equal(seen.status, 0, seen.stderr);
    return seen;
  };
  for (const given of [undefined, live]) {
    const seen = run(given);
    assert.equal(fs.existsSync(live), false, `기본 홈에 쓰지 않았다(KADAN_HOME=${given ?? '없음'})`);
    assert.ok(seen.home.startsWith(seen.tmp + path.sep), `${seen.home}은 실행별 폴더 안이다`);
    assert.equal(fs.existsSync(seen.home), false, '실행이 끝나면 함께 지워진다');
  }
  const own = path.join(user, 'own-home');
  assert.equal(run(own).home, own);
});
