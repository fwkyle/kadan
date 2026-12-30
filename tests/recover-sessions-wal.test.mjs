// Why: 복구 조사 도구는 모든 프로세스가 끝난 뒤 쓴다. 그때 원장은 -wal·-shm이 없는 WAL DB라 sqlite3 -readonly가 열지 못했다.
// 정상 종료·쓰는 중·비정상 종료 원장을 모두 빠짐없이 읽고, 원장 파일과 폴더를 바꾸지 않는지 본다.
// 합성 원장·가짜 tmux·시험 전용 TMPDIR만 쓴다. 운영 원장·운영 tmux에는 닿지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {spawn, spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {appendLedger} from '../src/ledger.mjs';
import * as recover from '../scripts/recover-sessions.mjs';

const script = fileURLToPath(new URL('../scripts/recover-sessions.mjs', import.meta.url));
const ID = '00000000-0000-4000-8000-000000000001', WAL_ID = '00000000-0000-4000-8000-000000000002';
const start = (role, cmd) => ({kind: 'start', role, session: `kadan-${role}`, floor: 'tmux', panePid: '17', cwd: `/fixture/${role}`,
  ...(cmd ? {cmd} : {})});
const stop = role => ({kind: 'stop', role, session: `kadan-${role}`, floor: 'tmux'});
const resume = id => `codex resume ${id} --model fixture-model`;
// 본 파일에 합쳐진 줄과, 나중에 붙는 줄. 뒤의 줄을 놓치면 끈역할은 옛 명령을 빌리고 새역할은 사라진다.
const MERGED = [start('끈역할', resume(ID)), start('그대로', resume(ID))];
const LATER = [stop('끈역할'), start('끈역할'), stop('그대로'), start('새역할', resume(WAL_ID))];
const LATER_MARK = Buffer.from(WAL_ID);
const names = events => events.map(e => [e.kind, e.role]);
const ALL = names([...MERGED, ...LATER]);
const dbOf = home => path.join(home, 'kadan.sqlite');
const sides = home => fs.readdirSync(home).filter(name => name.startsWith('kadan.sqlite-')).sort();

function newRoot(name = 'kadan') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-recover-wal-'));
  const home = path.join(root, name);
  for (const dir of ['bin', 'user', 'tmp']) fs.mkdirSync(path.join(root, dir));
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'bin', 'tmux'), '#!/bin/sh\nexit 1\n', {mode: 0o700});
  return {root, home, bin: path.join(root, 'bin'), tmp: path.join(root, 'tmp')};
}
// (가) 정상 종료: 모든 줄이 본 파일에 합쳐졌고 보조 파일이 없다.
function closed(t, name) {
  const f = newRoot(name);
  for (const e of [...MERGED, ...LATER]) appendLedger(e, f.home);
  assert.deepEqual(sides(f.home), [], '준비: 보조 파일이 없어야 한다');
  return f;
}
// (나) 쓰는 중: 다른 연결이 열려 있어 뒤의 줄이 -wal에만 있다.
function live(t, name, extra = []) {
  const f = newRoot(name);
  for (const e of MERGED) appendLedger(e, f.home);
  const holder = new DatabaseSync(dbOf(f.home));
  t.after(() => { if (holder.isOpen) holder.close(); });
  holder.prepare('SELECT count(*) FROM events').get();
  for (const e of [...LATER, ...extra]) appendLedger(e, f.home);
  assert.deepEqual(sides(f.home), ['kadan.sqlite-shm', 'kadan.sqlite-wal'], '준비: 보조 파일이 둘 다 있어야 한다');
  assert.equal(fs.readFileSync(dbOf(f.home)).includes(LATER_MARK), false, '준비: 뒤의 줄은 본 파일에 없어야 한다');
  assert.equal(fs.readFileSync(dbOf(f.home) + '-wal').includes(LATER_MARK), true, '준비: 뒤의 줄은 -wal에 있어야 한다');
  return {...f, holder};
}
// 비정상 종료: 쓰는 중이던 파일만 그대로 옮긴다. suffixes로 남은 보조 파일을 고른다.
function crashed(t, suffixes, name, extra) {
  const from = live(t, undefined, extra), f = newRoot(name);
  for (const suffix of ['', ...suffixes]) fs.copyFileSync(dbOf(from.home) + suffix, dbOf(f.home) + suffix);
  from.holder.close();
  return f;
}
const states = {
  '정상 종료(보조 파일 없음)': closed,
  '쓰는 중(뒤의 줄은 -wal에만)': live,
  '비정상 종료(-wal만 남음)': (t, name) => crashed(t, ['-wal'], name),
  '비정상 종료(-wal·-shm 모두 남음)': (t, name) => crashed(t, ['-wal', '-shm'], name),
};

const options = f => ({cwd: f.root, encoding: 'utf8', timeout: 20000,
  env: {...process.env, HOME: path.join(f.root, 'user'), KADAN_HOME: f.home, KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off',
    TMPDIR: f.tmp, PATH: `${f.bin}:${process.env.PATH}`}});
function investigate(f, ...args) {
  return spawnSync(process.execPath, [script, '--show-commands', ...args], options(f));
}
function snapshot(home) {
  const mark = file => {
    const stat = fs.statSync(file, {bigint: true, throwIfNoEntry: false});
    return stat && {size: stat.size, mtime: stat.mtimeNs, sha: createHash('sha256').update(fs.readFileSync(file)).digest('hex')};
  };
  return {files: fs.readdirSync(home).sort(), main: mark(dbOf(home)), wal: mark(dbOf(home) + '-wal')};
}
const block = (out, role) => out.split('\n\n').find(part => part.includes(`] ${role}  (`)) ?? '';
function assertComplete(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(block(result.stdout, '새역할'), new RegExp(`복구>.*${WAL_ID}`));
  assert.match(block(result.stdout, '끈역할'), /복구 명령 보류/);
  assert.equal(block(result.stdout, '끈역할').includes(ID), false, '끈 세대의 대화를 빌리지 않는다');
}
// 이 프로세스에서 직접 읽는다. 임시 사본 자리도 시험 전용 폴더로 돌린다.
function readHere(f) {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = f.tmp;
  try { return recover.readRoleEvents(dbOf(f.home)); }
  finally { process.env.TMPDIR = before; }
}
// 내장 함수를 잠시 바꿔 읽는 도중의 변화를 정해진 자리에 끼운다.
function patch(t, target, name, make) {
  const original = target[name];
  target[name] = make(original);
  t.after(() => { target[name] = original; });
}

for (const [label, make] of Object.entries(states)) {
  test(`${label}: 도구가 모든 줄을 읽고 원장 파일·폴더를 바꾸지 않는다`, t => {
    const f = make(t), before = snapshot(f.home);
    const result = investigate(f);
    t.diagnostic(`종료 ${result.status} ${result.stderr.trim()}`);
    assertComplete(result);
    assert.deepEqual(snapshot(f.home), before);
    assert.deepEqual(fs.readdirSync(f.tmp), [], '임시 사본이 남지 않는다');
  });

  test(`${label}: start·stop을 저장 순서대로 빠짐없이 돌려준다`, t => {
    const f = make(t);
    assert.deepEqual(names(readHere(f)), ALL);
    assert.deepEqual(fs.readdirSync(f.tmp), []);
  });

  test(`${label}: 공백·?·#·%·한글이 든 폴더에서도 읽는다`, t => {
    const f = make(t, '빈 칸?mode=rw&x#조각%23'), before = snapshot(f.home);
    assertComplete(investigate(f));
    assert.deepEqual(snapshot(f.home), before);
  });
}

test('읽기 전용 조회가 남긴 빈 -wal과 -shm이 있어도 읽는다', t => {
  const f = closed(t);
  const reader = new DatabaseSync(dbOf(f.home), {readOnly: true});
  reader.prepare('SELECT count(*) FROM events').get();
  reader.close();
  assert.deepEqual(sides(f.home), ['kadan.sqlite-shm', 'kadan.sqlite-wal'], '준비: 빈 보조 파일');
  const before = snapshot(f.home);
  assertComplete(investigate(f));
  assert.deepEqual(snapshot(f.home), before);
});

test('원장이 심볼릭 링크면 실제 파일 옆의 -wal까지 읽는다', t => {
  const f = live(t), linked = newRoot();
  fs.symlinkSync(dbOf(f.home), dbOf(linked.home));
  assertComplete(investigate(linked));
  assert.deepEqual(fs.readdirSync(linked.home), ['kadan.sqlite']);
});

test('DELETE 저널 DB: 깨진 JSON 줄과 다른 종류의 줄은 건너뛰고 저장 순서대로 읽는다', () => {
  const f = newRoot();
  const db = new DatabaseSync(dbOf(f.home));
  db.exec('CREATE TABLE events (payload TEXT)');
  const add = payload => db.prepare('INSERT INTO events VALUES (?)').run(payload);
  for (const payload of ['{"kind":"start","role":"깨짐"', null, JSON.stringify(start('가')), '{"kind":"send","note":{"kind":"stop"}}',
    JSON.stringify(stop('가')), JSON.stringify(start('나'))]) add(payload);
  db.close();
  const before = snapshot(f.home);
  assert.deepEqual(names(readHere(f)), [['start', '가'], ['stop', '가'], ['start', '나']]);
  assert.deepEqual(snapshot(f.home), before);
});

test('정상 종료 원장을 읽는 사이 쓰는 프로세스가 붙으면 결과를 버리고 새 줄까지 다시 읽는다', async t => {
  for (const keep of [true, false]) await t.test(keep ? '-wal이 새로 생김' : '합쳐지고 끝나 본 파일만 바뀜', t => {
    const f = closed(t);
    let changed = 0;
    patch(t, DatabaseSync.prototype, 'close', close => function () {
      close.call(this);
      if (changed++) return;
      if (keep) {
        const holder = new DatabaseSync(dbOf(f.home));
        t.after(() => close.call(holder));
        holder.prepare('SELECT count(*) FROM events').get();
      }
      appendLedger(start('늦은역할', resume(WAL_ID)), f.home);
      assert.equal(sides(f.home).length, keep ? 2 : 0, '준비: 보조 파일 상태');
    });
    assert.deepEqual(names(readHere(f)), [...ALL, ['start', '늦은역할']]);
  });
});

test('읽는 사이 보조 파일이 잠깐 생겼다 사라져도 실패로 끝내지 않고 다시 읽는다', t => {
  const f = closed(t), wal = dbOf(f.home) + '-wal';
  let reads = 0, seen = false;
  patch(t, DatabaseSync.prototype, 'close', close => function () {
    close.call(this);
    if (++reads === 1) fs.writeFileSync(wal, '');
  });
  // 도구가 생긴 것을 본 직후(-shm까지 확인한 뒤) 사라진다.
  patch(t, fs, 'existsSync', exists => file => {
    const found = exists(file);
    if (reads === 1 && !seen) { seen = true; fs.renameSync(wal, path.join(f.root, 'gone-wal')); }
    return found;
  });
  assert.deepEqual(names(readHere(f)), ALL);
  assert.deepEqual([reads, seen], [2, true]);
});

test('-wal 사본을 뜨는 사이 원장이 바뀌면 사본을 버리고 다시 읽는다', async t => {
  for (const keep of [true, false]) await t.test(keep ? '합쳐진 뒤 새 -wal이 시작됨(옛 본 파일과 새 -wal이 섞임)' : '합쳐지고 -wal이 사라짐', t => {
    // 표가 여러 쪽으로 늘어야 섞인 사본이 오류 없이 줄을 잃는다. 한 쪽이면 새 -wal에 앞의 줄이 모두 다시 실린다.
    const extra = Array.from({length: 20}, (_, i) => ({...stop(`채움${i}`), pad: 'x'.repeat(1000)}));
    const f = crashed(t, ['-wal'], undefined, extra);
    let copies = 0;
    patch(t, fs, 'copyFileSync', copy => (...args) => {
      copy(...args);
      if (++copies !== 1) return; // 본 파일만 복사한 직후 한 번
      if (keep) {
        const holder = new DatabaseSync(dbOf(f.home));
        t.after(() => holder.close());
        holder.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
      appendLedger(start('늦은역할', resume(WAL_ID)), f.home);
      assert.equal(sides(f.home).length, keep ? 2 : 0, '준비: 보조 파일 상태');
    });
    assert.deepEqual(names(readHere(f)), [...ALL, ...names(extra), ['start', '늦은역할']]);
    assert.deepEqual(fs.readdirSync(f.tmp), []);
  });
});

test('쓰는 프로세스가 판정 직후 끝나 sqlite3가 열지 못하면 정상 종료 경로로 다시 읽는다', t => {
  const f = crashed(t, ['-wal', '-shm']);
  // 가짜 sqlite3: 카단처럼 node:sqlite로 열고 닫아 -wal·-shm을 없앤 뒤, macOS 기본 sqlite3가 그때 내는 오류로 끝난다.
  // 진짜 sqlite3를 부르지 않는 이유: 리눅스판은 같은 원장을 열어 버려 경로 전환이 일어나지 않는다(CI에서 확인).
  const finish = path.join(f.root, 'finish.mjs');
  fs.writeFileSync(finish, `import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(process.env.KADAN_HOME + '/kadan.sqlite');
db.prepare('SELECT count(*) FROM events').get(); db.close();\n`);
  fs.writeFileSync(path.join(f.bin, 'sqlite3'), `#!/bin/sh
echo call >> '${f.root}/calls'
'${process.execPath}' '${finish}'
echo 'Error: in prepare, unable to open database file (14)' >&2
exit 14
`, {mode: 0o700});
  assertComplete(investigate(f));
  assert.equal(fs.readFileSync(path.join(f.root, 'calls'), 'utf8'), 'call\n', '한 번 실패한 뒤 다른 경로로 바꾼다');
  assert.deepEqual(sides(f.home), []);
});

test('읽을 때마다 원장이 바뀌면 세 번 만에 멈추고 실패를 알린다', t => {
  const f = closed(t);
  let reads = 0, busy = false;
  patch(t, DatabaseSync.prototype, 'close', close => function () {
    close.call(this);
    if (busy) return;
    busy = true; reads += 1;
    try { appendLedger(stop('그대로'), f.home); } finally { busy = false; }
  });
  assert.throws(() => readHere(f), /3번/);
  assert.equal(reads, 3);
});

for (const [label, suffixes] of [['보조 파일 없음', []], ['-wal·-shm 있음', ['-wal', '-shm']], ['-wal만 있음', ['-wal']]]) {
  test(`events 테이블이 없으면 원인을 밝히고 실패한다 — ${label}`, () => {
    const from = newRoot(), f = newRoot();
    const db = new DatabaseSync(dbOf(from.home));
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE other (x)');
    if (!suffixes.length) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const suffix of ['', ...suffixes]) fs.copyFileSync(dbOf(from.home) + suffix, dbOf(f.home) + suffix);
    db.close();
    const before = snapshot(f.home), result = investigate(f);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^오류: 원장 읽기 실패: .*no such table: events/);
    assert.equal(result.stderr.includes(f.root), false, '경로를 남기지 않는다');
    assert.deepEqual(snapshot(f.home), before);
    assert.deepEqual(fs.readdirSync(f.tmp), []);
  });
}

test('본 파일이 손상되면 실패한다', () => {
  const f = newRoot();
  fs.writeFileSync(dbOf(f.home), '이것은 SQLite 파일이 아니다'.repeat(100));
  const result = investigate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /원장 읽기 실패: .*not a database/);
});

test('사본을 뜨다 실패해도 사본을 지우고 임시 경로를 보이지 않는다', t => {
  const f = crashed(t, ['-wal']);
  fs.chmodSync(dbOf(f.home) + '-wal', 0);
  const result = investigate(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /원장 읽기 실패: EACCES/);
  assert.equal(result.stderr.includes(f.tmp), false);
  assert.deepEqual(fs.readdirSync(f.tmp), []);
  // 임시 폴더 자체를 만들지 못한 때도 같다.
  fs.chmodSync(dbOf(f.home) + '-wal', 0o600);
  const gone = investigate({...f, tmp: path.join(f.root, 'no-such-tmp')});
  assert.equal(gone.status, 1);
  assert.equal(gone.stderr.includes('no-such-tmp'), false, gone.stderr);
});

test('사본은 본인만 읽을 수 있는 폴더·파일로 만든다', t => {
  const f = crashed(t, ['-wal']), modes = [];
  for (const suffix of ['', '-wal']) fs.chmodSync(dbOf(f.home) + suffix, 0o644);
  patch(t, DatabaseSync.prototype, 'close', close => function () {
    const [dir] = fs.readdirSync(f.tmp);
    modes.push(fs.statSync(path.join(f.tmp, dir)).mode & 0o777);
    for (const suffix of ['', '-wal']) modes.push(fs.statSync(path.join(f.tmp, dir, `kadan.sqlite${suffix}`)).mode & 0o777);
    close.call(this);
  });
  assert.deepEqual(names(readHere(f)), ALL);
  assert.deepEqual(modes, [0o700, 0o600, 0o600]);
});

test('import해서 읽으면 -wal 사본을 써도 신호를 듣는 함수를 남기지 않는다', t => {
  const f = crashed(t, ['-wal']), count = () => ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
  const before = count();
  let during;
  patch(t, DatabaseSync.prototype, 'close', close => function () { during ??= count(); close.call(this); });
  assert.deepEqual(names(readHere(f)), ALL);
  assert.deepEqual([during, count()], [before, before]);
});

// 도구를 정해진 자리에서 멈춰 세우고 신호를 보낸 뒤 이어 가게 한다. 멈춘 동안 신호가 도착하므로 시간에 기대지 않는다.
const HOLD = {
  '본 파일만 복사한 때': `const copy = fs.copyFileSync; let n = 0;
fs.copyFileSync = (...args) => { copy(...args); if (++n === 1) hold(); };`,
  '사본을 읽는 때': `const close = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function () { hold(); close.call(this); };`,
};
for (const [label, code] of Object.entries(HOLD)) for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`-wal 사본을 쓰는 중 ${signal}을 받으면 사본을 지우고 그 신호로 끝난다 — ${label}`, async t => {
    const f = crashed(t, ['-wal']), before = snapshot(f.home);
    const ready = path.join(f.root, 'ready'), go = path.join(f.root, 'go'), hold = path.join(f.root, 'hold.mjs');
    fs.writeFileSync(hold, `import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
function hold() {
  fs.writeFileSync(${JSON.stringify(ready)}, '');
  for (let i = 0; i < 1000 && !fs.existsSync(${JSON.stringify(go)}); i += 1) nap();
}
${code}\n`);
    const child = spawn(process.execPath, ['--import', hold, script], {...options(f), stdio: ['ignore', 'pipe', 'pipe']});
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { out += part; });
    const ended = once(child, 'close');
    while (!fs.existsSync(ready) && child.exitCode === null) await new Promise(done => setTimeout(done, 10));
    assert.equal(fs.readdirSync(f.tmp).length, 1, '준비: 신호를 보낼 때 임시 사본이 있어야 한다');
    child.kill(signal);
    fs.writeFileSync(go, '');
    assert.deepEqual(await ended, [null, signal], '받은 신호로 끝난다');
    assert.deepEqual(fs.readdirSync(f.tmp), [], '임시 사본이 남지 않는다');
    assert.equal(out, '', '신호를 받은 뒤 결과를 내지 않는다');
    assert.deepEqual(snapshot(f.home), before);
  });
}
