// Why: 발령 글이 화면에는 들어갔는데 원장이 잠겨(SQLITE_BUSY) send 기록이 빠지면, 감독이 못 보낸 줄 알고 같은 일을 또 보낸다(KDN-TODO-429).
// 실제 CLI와 격리 tmux로 `work execute --dispatch`·`dispatch --task`·`send --task`가 화면에는 한 번만 넣고 기록만 다시 하는지 본다.
// 잠금은 받는 쪽 가짜 실행기가 글을 받는 순간 다른 연결로 쥔다. 함수 수준의 다시 하기 규칙은 send-record-lock.test.mjs에 있다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CardStore} from '../src/card-store.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {BRIEF_RECORD_RETRIES} from '../src/start-brief.mjs';
import {createDatabase, openDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const KEY = 'repo-a/work-lock', ROLE = 'lock-worker', ORDER = '잠금시험지시';
const SETTINGS = {version: 1, revision: 1, activePreset: 'P', presets: {P: {roles: {
  worker: {runner: 'codex', model: 'worker-model', effort: 'high'}}}},
runners: {codex: {spawn: 'codex -p lite --model "{model}" -c model_reasoning_effort="{effort}"'}}};

// 받은 글을 파일에 쌓고, hold 파일이 있으면 첫 글을 받는 순간 원장 쓰기 잠금을 쥔다. 그 밀리초가 지나거나 release 파일이 생기면 놓고 held를 지운다.
const RECEIVER = `import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
const dir=process.env.LOCK_TEST_DIR,hold=path.join(dir,'hold');
process.stdout.write('› ');
process.stdin.on('data',b=>{
  fs.appendFileSync(path.join(dir,'received'),b);
  if(!fs.existsSync(hold))return;
  const ms=Number(fs.readFileSync(hold,'utf8'));fs.unlinkSync(hold);
  const db=new DatabaseSync(path.join(process.env.KADAN_HOME,'kadan.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');db.exec('BEGIN IMMEDIATE');
  fs.writeFileSync(path.join(dir,'held'),'1');fs.writeFileSync(path.join(dir,'was-held'),'1');
  const until=Date.now()+ms,timer=setInterval(()=>{
    if(Date.now()<until&&!fs.existsSync(path.join(dir,'release')))return;
    clearInterval(timer);db.exec('ROLLBACK');db.close();fs.rmSync(path.join(dir,'held'),{force:true});
  },25);
});
fs.writeFileSync(path.join(dir,'ready'),'1');
`;

function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dispatch-lock-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dispatch-lock-aux-'));
  const socket = path.basename(home), file = name => path.join(dir, name);
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(SETTINGS));
  fs.writeFileSync(file('codex.mjs'), RECEIVER);
  fs.writeFileSync(file('codex'), `#!/bin/sh\nexec '${process.execPath}' '${file('codex.mjs')}' "$@"\n`, {mode: 0o755});
  fs.writeFileSync(file('body.md'), `# 구현\n\n## 읽고 시작할 것\n- ${file('body.md')} — 규칙\n`);
  const env = {...process.env, PATH: `${dir}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ROLE: '감독', LOCK_TEST_DIR: dir};
  for (const key of ['TMUX', 'TMUX_PANE']) delete env[key];
  const call = (args, extra = {}) => spawnSync(process.execPath, [CLI, ...args],
    {env: {...env, ...extra}, cwd: dir, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe']});
  const ok = (...args) => { const r = call(args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r; };
  t.after(() => {
    console.log(`격리 소켓 kill-server: ${socket}`);
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  });
  ok('work', 'create', KEY, '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건', '--owner', '감독',
    '--board', '시험판', '--repo-path', dir);
  ok('start', ROLE, '--hidden', '--profile', 'worker', '--no-prompt');
  for (let i = 0; i < 100 && !fs.existsSync(file('ready')); i++) spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(file('ready')), '가짜 실행기가 떴다');
  const execute = (...extra) => ['work', 'execute', KEY, '--revision', String(new WorkStore(home).get(KEY).revision),
    '--phase', 'implementation', '--round', '1', '--title', '구현', '--body-file', file('body.md'), '--note', '발령',
    '--assign', ROLE, ...extra];
  // 잠긴 동안(ms) 발령한다. busy: CLI 쪽 저장 한 번이 잠금을 기다리는 시간.
  const locked = (args, {ms, busy}) => {
    fs.writeFileSync(file('received'), '');
    for (const name of ['held', 'release', 'was-held']) fs.rmSync(file(name), {force: true});
    fs.writeFileSync(file('hold'), String(ms));
    const result = call(args, {KADAN_BUSY_TIMEOUT_MS: String(busy)});
    fs.writeFileSync(file('release'), '1');
    for (let i = 0; i < 100 && fs.existsSync(file('held')); i++) spawnSync('sleep', ['0.05']);
    assert.ok(fs.existsSync(file('was-held')), `글이 들어간 순간 잠갔다: ${result.stderr}`);
    return result;
  };
  const received = () => fs.readFileSync(file('received'), 'utf8').split(ORDER).length - 1;
  const sends = key => readLedger(home).filter(e => e.kind === 'send' && e.executionKey === key);
  return {home, call, ok, execute, locked, received, sends, newest: () => new CardStore(home).list().at(-1).key};
}

test('429: 발령 글이 들어간 뒤 원장이 잠겨도 화면에는 한 번만 넣고 기록만 다시 해 send 한 줄이 남는다', {skip: !hasTmux}, t => {
  const r = rig(t);
  const first = r.locked(r.execute('--dispatch', ORDER), {ms: 1800, busy: 900});
  const key = new WorkStore(r.home).get(KEY).executions.at(-1).key;
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([r.received(), r.sends(key).length], [1, 1], 'work execute --dispatch');
  for (const command of ['dispatch', 'send']) {
    const again = r.locked([command, ROLE, '--task', key, '--work', KEY, `${command} ${ORDER}`], {ms: 1800, busy: 900});
    assert.equal(again.status, 0, again.stderr);
    assert.equal(r.received(), 1, command);
  }
  assert.equal(r.sends(key).length, 3, '명령마다 한 줄');
});

test('429: 끝내 기록하지 못하면 화면에는 한 번만 들어갔고, 기록 못 함과 다시 보내지 말라를 알린다', {skip: !hasTmux}, t => {
  const r = rig(t);
  const failed = r.locked(r.execute('--dispatch', ORDER), {ms: 30_000, busy: 100});
  const key = new WorkStore(r.home).get(KEY).executions.at(-1).key;
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /화면에는 lock-worker에게 전달됐고 원장 기록만 실패.*지시를 다시 보내지 말고/);
  assert.doesNotMatch(failed.stderr, /전달 안 됨|다시 보내기:/);
  assert.deepEqual([r.received(), r.sends(key).length], [1, 0]);
  const direct = r.locked(['dispatch', ROLE, '--task', key, '--work', KEY, ORDER], {ms: 30_000, busy: 100});
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /화면에는 들어갔지만 기록 못 함 — 다시 보내지 말라/);
  assert.deepEqual([r.received(), r.sends(key).length], [1, 0]);
});

test('429: 보내기 전부터 원장이 잠겨 있으면 화면에 넣지 않고 못 보냈다고 알린다', {skip: !hasTmux}, t => {
  const r = rig(t);
  r.ok(...r.execute());
  const key = new WorkStore(r.home).get(KEY).executions.at(-1).key;
  const holder = openDatabase(r.home);
  holder.exec('BEGIN IMMEDIATE');
  let result;
  try {
    result = r.call(['dispatch', ROLE, '--task', key, '--work', KEY, ORDER],
      {KADAN_BUSY_TIMEOUT_MS: '100', KADAN_MAIL_DELIVERY_EXIT: '1'});
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  assert.match(result.stderr, /원장에 쓸 수 없어 보내지 않음/);
  assert.equal(r.sends(key).length, 0);
  assert.doesNotMatch(r.ok('read', ROLE).stdout, new RegExp(ORDER));
});

test('429: 배정 기록에 --dispatch를 함께 요청했는지가 남고, 그 뒤 다른 저장에는 옮겨 적지 않는다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dispatch-mark-')), body = path.join(home, 'body.md');
  fs.writeFileSync(body, '# 구현\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  workCommand(['create', KEY], {title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: '감독', 'repo-path': home,
    board: '시험판'}, {home, by: '감독'});
  const cards = new CardStore(home);
  const run = (extra, send) => {
    const flags = {revision: String(new WorkStore(home).get(KEY).revision), phase: 'implementation', round: '1', title: '구현',
      'body-file': body, note: '발령', assign: '작업자', ...extra};
    try { workCommand(['execute', KEY], flags, {home, by: '감독', send}); } catch { /* 보내기 실패도 배정 기록은 남는다 */ }
    return cards.get(new WorkStore(home).get(KEY).executions.at(-1).key);
  };
  const assigned = card => card.history.find(row => row.status === 'assigned');
  const only = run({});
  assert.equal(assigned(only).dispatchRequested, false, '배정만 함');
  const failed = run({dispatch: '지시'}, () => { throw Object.assign(new Error('못 보냄'), {delivery: 'not-sent'}); });
  assert.equal(assigned(failed).dispatchRequested, true, '보내기 실패');
  cards.update(failed.key, {activity: 'running'}, {revision: failed.revision, by: '작업자', note: '시작', noteKind: 'progress'});
  assert.equal('dispatchRequested' in cards.get(failed.key), false, '배정 줄에만 있다');
  // 손으로 배정한 카드처럼 이 명령을 거치지 않은 기록에는 칸이 없다(모름).
  const {key} = cards.create({repo: 'repo-a', id: 'by-hand', repoPath: home, body: fs.readFileSync(body, 'utf8')});
  cards.update(key, {status: 'assigned', scope: '범위', board: '시험판', role: '작업자', rallyId: 'r', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'fix'}, {revision: 1, by: '감독', note: '배정', manual: true});
  assert.equal('dispatchRequested' in cards.get(key), false);
});

// 잠금이 풀리기를 기다리는 동안 카드나 원장이 바뀌면 화면에 넣기 직전에 발령 조건을 다시 본다. 화면은 가짜 바닥, 잠금은 실제 SQLite다.
// change는 카드에 쓸 값, entry는 카드를 건드리지 않고 원장에만 붙는 사건이다.
const KEY_WAIT = 'repo-a/exec-wait', transferred = extra => ({kind: 'handover', phase: 'transferred', to: 'next-worker', by: '감독', ...extra});
for (const [name, change, refused, entry] of [
  ['취소', {status: 'cancelled'}, /중앙 카드 발령 불가.*cancelled/],
  ['보류', {status: 'hold'}, /중앙 카드 발령 불가.*hold/],
  ['담당 변경', {role: 'other-worker'}, /중앙 카드 발령 불가.*other-worker/],
  ['메모만 추가', {}, null],
  ['원장에 완료 확정만', null, /이미 완료 확정된 실행/, {kind: 'done', role: ROLE, taskId: 'exec-wait', result: 'ok', by: '감독'}],
  ['원장에 인계 확정만', null, /중앙 카드 발령 불가.*next-worker/, transferred({from: ROLE, taskIds: [KEY_WAIT]})],
  ['다른 역할의 완료', null, null, {kind: 'done', role: 'other-worker', taskId: 'exec-other', result: 'ok', by: '감독'}],
  ['다른 실행의 인계', null, null, transferred({from: ROLE, taskIds: ['repo-a/exec-other']})],
  ['끝나지 않은 인계', null, null, {...transferred({from: ROLE, taskIds: [KEY_WAIT]}), phase: 'requested'}],
  ['상관없는 사건', null, null, {kind: 'watch-cycle', by: '감시기'}],
]) {
  test(`429: 보내기 전 잠금을 기다리는 사이 카드가 바뀌면(${name}) ${refused ? '화면에 넣지 않는다' : '그대로 한 번 보낸다'}`, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-dispatch-wait-')), before = process.env.KADAN_BUSY_TIMEOUT_MS;
    process.env.KADAN_BUSY_TIMEOUT_MS = '20';
    t.after(() => { if (before === undefined) delete process.env.KADAN_BUSY_TIMEOUT_MS; else process.env.KADAN_BUSY_TIMEOUT_MS = before; });
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    const session = `kadan-${ROLE}`, screens = [];
    appendLedger({kind: 'start', role: ROLE, session, floor: 'tmux', panePid: '42', by: '감독', roleProfile: 'worker', cwd: home,
      cmd: 'codex -p lite --model worker-model -c model_reasoning_effort="high"'}, home);
    const cards = new CardStore(home);
    const {key} = cards.create({repo: 'repo-a', id: 'exec-wait', repoPath: home, body: '# 구현\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n'});
    cards.update(key, {status: 'assigned', scope: '격리', board: 'repo-a', role: ROLE, rallyId: 'r', rallyTitle: '구현', rallyRound: '1',
      rallyStep: 'implementation'}, {revision: 1, by: '감독', note: '배정', manual: true});
    let holder = openDatabase(home);
    const release = () => { holder?.exec('ROLLBACK'); holder?.close(); holder = null; };
    holder.exec('BEGIN IMMEDIATE');
    const floor = {name: 'tmux', alive: () => true, pid: () => '42', read: () => '›',
      send: (_session, message) => { screens.push(message); return {keyDelivery: 'sent', inputAcceptance: 'unconfirmed'}; }};
    const send = () => guardedSend({floor, session, home, role: ROLE, taskId: key, message: ORDER, roleProfile: 'worker', recordedPid: '42',
      env: {KADAN_ROLE: '감독', KADAN_HOME: home}, recordRetries: BRIEF_RECORD_RETRIES, recordRetrySleep: () => {
        if (!holder) return;
        release();
        if (change) cards.update(key, change, {revision: 2, by: '감독', note: '기다리는 사이 변경', manual: true});
        else appendLedger(entry, home);
      }});
    try {
      if (refused) assert.throws(send, error => error.delivery === 'not-sent' && refused.test(error.message));
      else send();
    } finally { release(); }
    assert.equal(cards.get(key).revision, change ? 3 : 2);
    if (entry) assert.ok(readLedger(home).some(e => e.kind === entry.kind), '기다리는 사이에 실제로 붙었다');
    assert.equal(screens.length, refused ? 0 : 1);
    assert.equal(readLedger(home).filter(e => e.kind === 'send').length, refused ? 0 : 1);
  });
}
