// 자유 세션(solo) PR 5: 일괄 우편 `kadan solo mail` — 경로 기준 레포 경계, 수신자 네 값 고정과 두 번의 재대조,
// 여섯 결과, 0명·20명 상한, 금지 옵션, batchId, 내 줄(행 번호)만 건너뛰는 스냅샷, 단건 우편 불변.
// 격리 홈과 가짜 바닥만 쓴다(tmux·운영 홈 접촉 없음). 마지막 묶음만 실제 CLI를 띄우되 자유 세션이 없는 홈이라 바닥을 부르지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SOLO_MAIL_MAX, SOLO_MAIL_USAGE, cmdSoloMail, matchesPin, repoKeyOf, soloGeneration} from '../src/solo-mail.mjs';
import {appendLedger, readLedger, readSendLedgerNarrow} from '../src/ledger.mjs';
import {createSendSnapshot} from '../src/send-snapshot.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {Mailbox} from '../src/mailbox.mjs';

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ksmail-${name}-`)));
const git = (cwd, ...args) => {
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  const r = spawnSync('git', ['-C', cwd, ...who, ...args], {encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
};
const folder = (name, parent = tmp('dir')) => {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};
const repo = name => { const dir = folder(name); git(dir, 'init', '-q'); return dir; };
const hold = () => Object.assign(new Error('전송 보류: 사람이 이 창에서 최근 입력함'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'});

// 가짜 바닥: 세션마다 {pid, onSend(끼어드는 일), fail(던질 오류를 만드는 함수)}.
function fakeFloor() {
  const sessions = new Map(), sent = [];
  return {name: 'fake', sessions, sent,
    alive: session => sessions.has(session),
    pid: session => sessions.get(session)?.pid ?? null,
    send(session, message) {
      const state = sessions.get(session);
      state.onSend?.();
      if (state.fail) throw state.fail();
      sent.push({session, message});
      return {keyDelivery: 'sent', inputAcceptance: 'unknown'};
    }};
}

let nextPid = 1000;
function fixture() {
  const home = tmp('home'), floor = fakeFloor(), base = repo('proj');
  const add = entry => appendLedger(entry, home);
  // 살아 있는 자유 세션 하나: 시작 기록 + 바닥 세션. live: false면 바닥에는 없다.
  const solo = (role, {cwd = base, profile = 'solo', live = true, ...state} = {}) => {
    const pid = String(nextPid++), session = `kadan-${role}`;
    add({kind: 'start', floor: 'fake', role, session, panePid: pid, roleProfile: profile, cmd: 'fake-ai', ...(cwd ? {cwd} : {})});
    if (live) floor.sessions.set(session, {pid, ...state});
    return {role, session, pid};
  };
  const sends = () => readLedger(home).filter(e => e.kind === 'send');
  return {home, floor, base, add, solo, sends};
}
function run(f, args, flags = {}, opts = {}) {
  const lines = [];
  let error = null, value = null, stdinReads = 0;
  try {
    value = cmdSoloMail(args, flags, {home: f.home, cwd: opts.cwd ?? f.base, env: {KADAN_ROLE: opts.self ?? 'proj-solo-9'},
      floor: f.floor, out: line => lines.push(line), conflict: opts.conflict ?? (() => null),
      readStdin: () => { stdinReads++; return opts.stdin ?? ''; }, ...opts.deps});
  } catch (caught) { error = caught; }
  return {lines, text: lines.join('\n'), error, value, stdinReads};
}
const refused = (r, pattern, code) => {
  assert.ok(r.error, `거절해야 한다: ${r.text}`);
  assert.equal(r.error.exitCode, code, r.error.message);
  assert.match(r.error.message, pattern);
};
const names = r => r.value.recipients.map(pin => pin.role);
const outcomes = r => Object.fromEntries(r.value.results.map(x => [x.role, x.outcome]));

test('레포 경계는 경로다: worktree는 들고, 이름만 같은 다른 저장소·git 밖 폴더·소속 모름·꺼짐·잠듦·자기 자신은 빠진다', () => {
  const f = fixture();
  git(f.base, 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = path.join(path.dirname(f.base), 'proj-wt');
  git(f.base, 'worktree', 'add', '-q', worktree);
  const sameName = repo('proj'), outside = folder('memo');
  const a1 = f.solo('proj-solo-1');
  f.solo('proj-solo-2', {cwd: worktree});
  f.solo('proj-solo-3', {cwd: sameName});
  f.solo('memo-solo-1', {cwd: outside});
  f.solo('proj-solo-4', {cwd: null});
  f.solo('proj-solo-5', {cwd: path.join(f.base, '없는-폴더')});
  f.solo('proj-solo-9');
  f.solo('proj-solo-6', {live: false});
  const stopped = f.solo('proj-solo-7', {live: false}), asleep = f.solo('proj-solo-8', {live: false});
  f.add({kind: 'stop', role: stopped.role, session: stopped.session});
  f.add({kind: 'stop', role: asleep.role, session: asleep.session, sleep: true});
  f.solo('proj-감독', {profile: 'conductor'});
  // 살아 있는 세션에 다시 붙은 기록(같은 PID, 명령 없음, 다른 폴더)은 세대도 소속도 바꾸지 않는다.
  f.add({kind: 'start', floor: 'fake', role: a1.role, session: a1.session, panePid: a1.pid, roleProfile: 'solo', cwd: outside});

  const asked = [];
  const repoKey = dir => { asked.push(dir); return repoKeyOf(dir); };
  const dry = run(f, ['안녕'], {'dry-run': true}, {deps: {repoKey}});
  assert.equal(dry.error, null, dry.error?.message);
  assert.deepEqual(names(dry), ['proj-solo-1', 'proj-solo-2']);
  assert.deepEqual(dry.value.excluded, {off: 2, asleep: 1, unknown: 2, self: 1, other: 2});
  assert.match(dry.text, /받는 자유 세션 2명 \(지금 폴더 저장소\)/);
  assert.match(dry.text, /제외: 꺼짐 2 · 잠듦 1 · 소속 모름 2 · 자기 자신 1 · 다른 저장소 2 — 다른 저장소까지 보내려면 --all/);
  // --dry-run: 전송·기록 0건, 같은 폴더는 git에 한 번만 묻는다.
  assert.match(dry.text, /보내지 않았다\(--dry-run\)/);
  assert.equal(dry.value.exitCode, 0);
  assert.equal(f.floor.sent.length + f.sends().length, 0);
  assert.equal(new Set(asked).size, asked.length, `같은 폴더를 두 번 물었다: ${asked}`);

  // --all: 이 기계의 살아 있는 solo 전부(소속 확인이 필요 없다). 자기 자신·꺼짐·잠듦은 그대로 빠진다.
  const everyone = run(f, ['안녕'], {all: true, 'dry-run': true});
  assert.deepEqual(names(everyone), ['memo-solo-1', 'proj-solo-1', 'proj-solo-2', 'proj-solo-3', 'proj-solo-4', 'proj-solo-5']);
  assert.deepEqual(everyone.value.excluded, {off: 2, asleep: 1, unknown: 0, self: 1, other: 0});
  // git 밖 폴더에서 부르면 그 폴더의 실제 경로가 기준이다. 이름만 같은 저장소에서 부르면 그 저장소의 solo만 받는다.
  assert.deepEqual(names(run(f, ['안녕'], {'dry-run': true}, {cwd: outside})), ['memo-solo-1']);
  assert.deepEqual(names(run(f, ['안녕'], {'dry-run': true}, {cwd: sameName})), ['proj-solo-3']);
});

test('시작 기록의 PID와 지금 pane PID가 다르면 누구인지 확인할 수 없어 소속 모름으로 뺀다', () => {
  const f = fixture(), a = f.solo('proj-solo-1');
  f.floor.sessions.get(a.session).pid = '1';
  refused(run(f, ['안녕']), /받는 자유 세션이 없다 — 보내지 않았다\(제외: 꺼짐 0 · 잠듦 0 · 소속 모름 1/, 1);
});

test('본문: 맨 앞의 --를 떼고, 위치 인자가 없으면 표준 입력을 읽고, 두 곳에 있거나 비면 거절한다', () => {
  const f = fixture(), a = f.solo('proj-solo-1');
  assert.equal(run(f, ['--', '--force로', '시작하는', '본문']).value.exitCode, 0);
  assert.match(f.floor.sent.at(-1).message, /--force로 시작하는 본문/);
  const piped = run(f, [], {}, {stdin: '파일 본문\n둘째 줄\n\n'});
  assert.equal(piped.stdinReads, 1);
  // 끝의 빈 줄은 떼고 보낸다(바로 뒤에 우편 ID 안내가 한 줄 띄고 붙는다).
  assert.match(f.floor.sent.at(-1).message, /파일 본문\n둘째 줄\n\n우편 ID:/);
  assert.deepEqual(f.floor.sent.map(x => x.session), [a.session, a.session]);

  const both = run(f, ['위치', '본문'], {}, {conflict: () => 'unread-file', stdin: '버려질 본문'});
  refused(both, /본문이 두 곳에 있다/, 2);
  assert.equal(both.stdinReads, 0);
  refused(run(f, [], {}, {stdin: ''}), /보낼 본문이 비어 있다/, 2);
  refused(run(f, [], {}, {stdin: ' \n\t\n'}), /보낼 본문이 비어 있다/, 2);
  refused(run(f, ['가'.repeat(30000)]), /64KiB 이내/, 2);
  assert.equal(f.floor.sent.length, 2);
});

test('금지 옵션 7종과 모르는 옵션은 본문을 읽기 전에 종료 코드 2로 거절한다', () => {
  const f = fixture(); f.solo('proj-solo-1');
  for (const name of ['work', 'execution', 'task', 'raw', 'expect-reply', 'reply-to', 'reply-final']) {
    const r = run(f, [], {[name]: name === 'raw' || name.startsWith('expect') || name.endsWith('final') ? true : 'x'}, {stdin: '본문'});
    refused(r, new RegExp(`kadan solo mail은 --${name}을\\(를\\) 받지 않는다`), 2);
    assert.equal(r.stdinReads, 0);
  }
  for (const name of ['name', 'cmd', 'hidden', 'mailbox', 'keep-turn', 'role']) {
    refused(run(f, ['본문'], {[name]: true}), new RegExp(`받지 않는 옵션: --${name}`), 2);
  }
  const help = run(f, [], {help: true});
  assert.deepEqual([help.text, help.value.exitCode, help.stdinReads], [SOLO_MAIL_USAGE, 0, 0]);
  assert.equal(f.floor.sent.length + f.sends().length, 0);
});

test(`0명이면 종료 코드 1, ${SOLO_MAIL_MAX}명을 넘으면 목록만 보여 주고 종료 코드 1 — 둘 다 보내지 않는다`, () => {
  const f = fixture();
  refused(run(f, ['안녕']), /받는 자유 세션이 없다 — 보내지 않았다/, 1);
  for (let i = 1; i <= SOLO_MAIL_MAX + 1; i++) f.solo(`proj-solo-${100 + i}`);
  const over = run(f, ['안녕']);
  refused(over, /21명으로 20명을 넘는다 — 보내지 않았다.*kadan mail <이름> <본문>/, 1);
  assert.match(over.text, /받는 자유 세션 21명/);
  assert.match(over.text, /proj-solo-121/);
  assert.equal(f.floor.sent.length + f.sends().length, 0);
});

// 검수 da242b52-5
test('다른 작업이 역할 잠금을 쥐어 보관한 우편은 입력 보호가 아니라 그 이유를 적는다', () => {
  const f = fixture();
  f.solo('proj-solo-1');
  const r = run(f, ['공지'], {}, {deps: {send: options => guardedSend({...options, acquireLock: () => null})}});
  assert.deepEqual(outcomes(r), {'proj-solo-1': 'stored'});
  assert.equal(r.value.exitCode, 0);
  assert.match(r.text, /^보관: proj-solo-1 — 다른 작업\(재우기·깨우기·재시작·끄기나 다른 전송\)이 이 역할을 쓰는 중이라 우편함에 넣었다/m);
  assert.doesNotMatch(r.text, /^보관: .*입력 보호/m);
});

test('여섯 결과를 한 줄씩 가르고, 실패해도 나머지에게 계속 보내며, 하나라도 전달·보관이 아니면 종료 코드 1이다', () => {
  const f = fixture();
  const gone = f.solo('proj-solo-3');
  f.solo('proj-solo-1', {onSend: () => f.floor.sessions.delete(gone.session)});
  f.solo('proj-solo-2', {fail: hold});
  f.solo('proj-solo-4', {fail: () => Object.assign(new Error('붙여넣기 전 거절'), {code: 'KADAN_SOMETHING', delivery: 'not-sent'})});
  f.solo('proj-solo-5', {fail: () => new Error('응답 유실')});
  f.solo('proj-solo-6');
  f.solo('proj-solo-7');
  // 여섯째는 창에 넣은 뒤 원장 기록만 실패한다.
  const send = options => guardedSend(options.role === 'proj-solo-6'
    ? {...options, record: () => { throw new Error('디스크 가득'); }} : options);
  const r = run(f, ['공지'], {}, {deps: {send}});
  assert.equal(r.error, null, r.error?.message);
  assert.deepEqual(outcomes(r), {'proj-solo-1': 'delivered', 'proj-solo-2': 'stored', 'proj-solo-3': 'changed',
    'proj-solo-4': 'not-sent', 'proj-solo-5': 'unknown', 'proj-solo-6': 'sent-unrecorded', 'proj-solo-7': 'delivered'});
  assert.equal(r.value.exitCode, 1);
  for (const pattern of [/^전달: proj-solo-1$/m, /^보관: proj-solo-2 — 입력 보호로 바로 넣지 못해 우편함에 넣었다/m,
    /^대상 바뀜: proj-solo-3 — .*보내지도 보관하지도 않았다/m, /^미전송: proj-solo-4 — 넣기 전에 멈췄다: 붙여넣기 전 거절$/m,
    /^전달 불명: proj-solo-5 — .*자동으로 다시 보내지 않는다\(중복 위험\)/m,
    /^전달됨 · 기록 실패: proj-solo-6 — .*다시 보내지 마라: 디스크 가득$/m, /^전달: proj-solo-7$/m,
    /^묶음 [0-9a-f-]{36} — 전달 2명, 보관 1명, 대상 바뀜 1명, 미전송 1명, 전달 불명 1명, 전달됨 · 기록 실패 1명 — .*종료 코드 1/m]) {
    assert.match(r.text, pattern);
  }
  // batchId: 바로 넣은 줄과 보관한 줄 양쪽에 같은 값. 실패한 수신자의 줄은 없고 다시 보내지도 않는다.
  const rows = f.sends();
  assert.deepEqual(rows.map(e => [e.role, e.transport ?? 'direct', e.batchId]), [
    ['proj-solo-1', 'direct', r.value.batchId], ['proj-solo-2', 'mailbox', r.value.batchId],
    ['proj-solo-7', 'direct', r.value.batchId]]);
  assert.match(r.value.batchId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(f.floor.sent.map(x => x.session).sort(),
    ['kadan-proj-solo-1', 'kadan-proj-solo-6', 'kadan-proj-solo-7']);
});

test('전원이 전달이거나 보관이면 종료 코드 0이다', () => {
  const f = fixture();
  f.solo('proj-solo-1');
  f.solo('proj-solo-2', {fail: hold});
  const r = run(f, ['공지']);
  assert.deepEqual([r.value.exitCode, outcomes(r)], [0, {'proj-solo-1': 'delivered', 'proj-solo-2': 'stored'}]);
  assert.doesNotMatch(r.text, /종료 코드 1/);
});

// 목록을 뽑은 뒤 첫 수신자에게 보내는 순간 둘째 수신자에게 일이 생긴다. 둘째는 사람이 입력 중이 아니어도, 입력 중이어도 보관되면 안 된다.
const interruptions = {
  '세션이 사라짐': (f, target) => f.floor.sessions.delete(target.session),
  'pane PID가 바뀜': (f, target) => { f.floor.sessions.get(target.session).pid = '77'; },
  '같은 이름으로 감독이 다시 뜸(원장 세대만 바뀌고 PID는 같음)': (f, target) => {
    f.add({kind: 'stop', role: target.role, session: target.session});
    f.add({kind: 'start', floor: 'fake', role: target.role, session: target.session, panePid: target.pid,
      roleProfile: 'conductor', cmd: 'fake-ai', cwd: f.base});
  },
  '같은 이름으로 새 solo가 다시 뜸(새 PID)': (f, target) => {
    f.add({kind: 'stop', role: target.role, session: target.session});
    f.add({kind: 'start', floor: 'fake', role: target.role, session: target.session, panePid: '88',
      roleProfile: 'solo', cmd: 'fake-ai', cwd: f.base});
    f.floor.sessions.get(target.session).pid = '88';
  },
};
for (const [name, interrupt] of Object.entries(interruptions)) {
  for (const typing of [false, true]) {
    test(`보내기 직전 재대조: ${name}${typing ? ' + 사람 입력 중' : ''} → 대상 바뀜, 전달·보관 0건`, () => {
      const f = fixture();
      const target = f.solo('proj-solo-2', typing ? {fail: hold} : {});
      f.solo('proj-solo-1', {onSend: () => interrupt(f, target)});
      const r = run(f, ['공지']);
      assert.deepEqual(outcomes(r), {'proj-solo-1': 'delivered', 'proj-solo-2': 'changed'});
      assert.equal(r.value.exitCode, 1);
      assert.deepEqual(f.sends().map(e => e.role), ['proj-solo-1']);
      assert.deepEqual(f.floor.sent.map(x => x.session), ['kadan-proj-solo-1']);
    });
  }
}

test('보관 직전 재대조(잠금 밖 바닥): 사람 입력으로 미뤄진 사이 세션이 사라지거나 PID가 바뀌면 보관하지 않는다', () => {
  for (const change of [(f, t) => f.floor.sessions.delete(t.session), (f, t) => { f.floor.sessions.get(t.session).pid = '66'; }]) {
    const f = fixture();
    const target = f.solo('proj-solo-1', {fail: () => { change(f, target); return hold(); }});
    const r = run(f, ['공지']);
    assert.deepEqual(outcomes(r), {'proj-solo-1': 'changed'});
    assert.equal(f.sends().length, 0);
  }
});

test('보관 직전 재대조(잠금 안 원장): 바닥 확인 뒤 같은 이름의 새 세대가 원장에 붙으면 쓰지 않는다 — 본문 파일도 남지 않는다', () => {
  for (const profile of ['conductor', 'solo']) {
    const f = fixture();
    const target = f.solo('proj-solo-1', {fail: hold});
    let checked = null;
    // mailboxOf는 잠금 밖 바닥 확인 뒤, 우편함 쓰기 전에 불린다. 그 틈에 새 세대의 시작 기록이 붙는다(바닥은 그대로 살아 있다).
    const mailboxOf = (home, role) => {
      f.add({kind: 'stop', role: target.role, session: target.session});
      f.add({kind: 'start', floor: 'fake', role: target.role, session: target.session, panePid: target.pid,
        roleProfile: profile, cmd: 'fake-ai', cwd: f.base});
      const box = new Mailbox(home, role), send = box.send.bind(box);
      box.send = (options, extra) => send(options, {...extra, beforeStore: () => { checked = 'called'; extra.beforeStore(); }});
      return box;
    };
    const r = run(f, ['공지'], {}, {deps: {mailboxOf}});
    assert.deepEqual(outcomes(r), {'proj-solo-1': 'changed'});
    assert.equal(checked, 'called');
    assert.equal(f.sends().length, 0);
    assert.equal(fs.existsSync(path.join(f.home, 'mail')) ? fs.readdirSync(path.join(f.home, 'mail')).length : 0, 0);
  }
});

test('사람 입력으로 미뤄진 경우에만 보관한다: 우편함 줄에 batchId가 남고 받는 쪽 우편함에서 읽힌다', () => {
  const f = fixture();
  f.solo('proj-solo-1', {fail: hold});
  const r = run(f, ['공지 본문']);
  assert.deepEqual(outcomes(r), {'proj-solo-1': 'stored'});
  const [row] = f.sends();
  assert.deepEqual([row.transport, row.batchId, row.by, row.mailKind], ['mailbox', r.value.batchId, 'proj-solo-9', 'report']);
  const [letter] = new Mailbox(f.home, 'proj-solo-1').list();
  assert.equal(letter.mailId, row.mailId);
  assert.match(new Mailbox(f.home, 'proj-solo-1').read(row.mailId).body, /공지 본문/);
});

test('네 값: 지문은 그 세대를 띄운 시작 기록으로 만들어 다시 붙은 기록에는 바뀌지 않고, 새 세대에는 바뀐다', () => {
  const f = fixture(), a = f.solo('proj-solo-1');
  const read = () => readSendLedgerNarrow(f.home);
  const pin = soloGeneration(read(), a.session).pin;
  assert.deepEqual([pin.role, pin.panePid, pin.roleProfile, pin.cwd], [a.role, a.pid, 'solo', f.base]);
  assert.match(pin.startDigest, /^[0-9a-f]{64}$/);
  f.add({kind: 'start', floor: 'fake', role: a.role, session: a.session, panePid: a.pid, roleProfile: 'solo', cwd: os.tmpdir()});
  assert.equal(matchesPin(read(), pin), true);
  f.add({kind: 'stop', role: a.role, session: a.session});
  assert.deepEqual([matchesPin(read(), pin), soloGeneration(read(), a.session).state], [false, 'off']);
  f.add({kind: 'start', floor: 'fake', role: a.role, session: a.session, panePid: a.pid, roleProfile: 'solo', cmd: 'fake-ai', cwd: f.base});
  assert.equal(matchesPin(read(), pin), false);
});

// 원장을 몇 번 처음부터 읽는지 센다.
const counting = (home, reads, ownRows) => createSendSnapshot(home, {ownRows,
  readEntries: () => { reads.push(1); return readSendLedgerNarrow(home); }});

test('스냅샷: 이번 묶음이 쓴 줄은 행 번호로 건너뛰어 원장을 한 번만 읽는다 — 건너뛰지 않으면 수신자마다 다시 읽는다', () => {
  const batch = withOwnRows => {
    const f = fixture(), reads = [];
    for (let i = 1; i <= 4; i++) f.solo(`proj-solo-${i}`, i === 2 ? {fail: hold} : {});
    const r = run(f, ['공지'], {}, {deps: {snapshotOf: (home, options) => counting(home, reads, withOwnRows ? options.ownRows : null)}});
    assert.deepEqual(Object.values(outcomes(r)), ['delivered', 'stored', 'delivered', 'delivered']);
    return reads.length;
  };
  assert.equal(batch(true), 1);
  assert.equal(batch(false), 4);
});

test('스냅샷: 전송과 무관한 감시 줄이 내 줄 사이에 끼어도 다시 읽지 않고, 남의 우편·시작·종료가 한 줄이라도 끼면 바로 다시 읽는다', () => {
  const external = {
    '감시 주기(무관한 종류)': [f => f.add({kind: 'watch-cycle', cycle: 1}), 1],
    '남이 보낸 우편': [f => f.add({kind: 'send', mailId: randomUUID(), role: 'proj-solo-3', session: 'kadan-proj-solo-3', by: '남', floor: 'fake'}), 2],
    '다른 역할의 시작': [f => f.add({kind: 'start', floor: 'fake', role: 'proj-작업자', session: 'kadan-proj-작업자', panePid: '5', cmd: 'x'}), 2],
    '다른 역할의 종료': [f => f.add({kind: 'stop', role: 'proj-작업자', session: 'kadan-proj-작업자'}), 2],
  };
  for (const [name, [write, expected]] of Object.entries(external)) {
    const f = fixture(), reads = [];
    f.solo('proj-solo-1');
    // 둘째에게 보내는 도중(첫째의 내 줄이 이미 붙은 뒤) 밖에서 한 줄이 붙는다. 셋째 차례의 확인이 그것을 본다.
    f.solo('proj-solo-2', {onSend: () => write(f)});
    f.solo('proj-solo-3');
    const r = run(f, ['공지'], {}, {deps: {snapshotOf: (home, options) => counting(home, reads, options.ownRows)}});
    assert.deepEqual(Object.values(outcomes(r)), ['delivered', 'delivered', 'delivered'], name);
    assert.equal(reads.length, expected, name);
  }
});

test('스냅샷: own은 잠금 안에서 쓴 줄의 행 번호만 적고, 내 줄과 같은 종류를 남이 쓰면 건너뛰지 않는다', () => {
  const home = tmp('home'), ownRows = new Set();
  appendLedger({kind: 'start', role: 'a', session: 'kadan-a', panePid: '1', cmd: 'x'}, home);
  const snapshot = createSendSnapshot(home, {ownRows});
  const first = snapshot.entries.length;
  const mail = by => appendLedger({kind: 'send', mailId: randomUUID(), role: 'a', session: 'kadan-a', by, floor: 'fake'}, home);
  assert.equal(snapshot.own(() => { mail('나'); return 'ok'; }), 'ok');
  assert.equal(ownRows.size, 1);
  assert.notEqual(snapshot.refresh(), null);
  assert.equal(snapshot.entries.length, first);
  // 쓰기가 실패하면 적지 않는다.
  assert.throws(() => snapshot.own(() => { throw new Error('실패'); }), /실패/);
  assert.equal(ownRows.size, 1);
  snapshot.own(() => mail('나'));
  mail('남');
  assert.equal(snapshot.refresh(), null);
  assert.equal(snapshot.entries.length, first + 3);
});

test('단건 우편 불변: 묶음 인자를 주지 않으면 원장 줄에 batchId가 없고 스냅샷은 예전처럼 우편 한 줄에 다시 읽는다', () => {
  const f = fixture(), a = f.solo('proj-solo-1'), reads = [];
  const snapshot = counting(f.home, reads, undefined);
  const base = {floor: f.floor, session: a.session, role: a.role, recordedPid: a.pid, busyMail: true, snapshot,
    env: {KADAN_HOME: f.home, KADAN_ROLE: '보내는쪽'}, record: entry => appendLedger(entry, f.home), saveBody: () => {}};
  const entry = guardedSend({...base, message: '하나'});
  assert.equal(Object.hasOwn(entry, 'batchId'), false);
  guardedSend({...base, message: '둘'});
  assert.equal(reads.length, 2);
  // own은 건너뛸 묶음이 없으면 받은 쓰기를 그대로 부를 뿐이다.
  assert.equal(snapshot.own(() => 'same'), 'same');
  new Mailbox(f.home, a.role).send({by: '보내는쪽', message: '셋'}, {snapshot});
  const rows = f.sends();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'batchId')));
  // 묶음 전송이 쓴 줄과 단건 줄의 칸 차이는 batchId 하나다.
  const batch = guardedSend({...base, message: '넷', batchId: 'b-1'});
  const keys = row => Object.keys(row).filter(key => key !== 'batchId').sort();
  assert.deepEqual(keys(batch), keys(entry));
});

// 실제 CLI: 자유 세션이 없는 격리 홈이라 바닥(tmux)을 부르지 않는다.
function cli(args, {stdin = 'ignore', cwd = os.tmpdir()} = {}) {
  const home = tmp('clihome');
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux',
    KADAN_NOTIFY: 'off', KADAN_ROTTIE_AUTO_ATTACH: 'off', KADAN_ROLE: ''};
  const r = spawnSync(process.execPath, [cliPath, 'solo', 'mail', ...args], {env, cwd, encoding: 'utf8', timeout: 20000,
    stdio: [stdin, 'pipe', 'pipe']});
  return {status: r.status, out: r.stdout, err: r.stderr, home};
}

// 실제 바닥: 격리 tmux 서버(-L 격리 이름)에 진짜 `kadan start --profile solo`로 띄운 세션에 보낸다.
// 시작 기록의 모양(명령·pane PID·폴더)과 바닥의 PID 대조가 가짜 바닥이 아니라 실제 코드끼리 맞는지 본다.
test('실제 CLI + 격리 tmux: kadan start로 띄운 solo 둘에게 전달하고, 꺼진 세션은 다음 실행의 목록에서 빠진다',
  {skip: spawnSync('tmux', ['-V']).status !== 0}, t => {
    const home = tmp('tmuxhome'), socket = path.basename(home), cwd = repo('live-repo');
    const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux',
      KADAN_NOTIFY: 'off', KADAN_ROTTIE_AUTO_ATTACH: 'off'};
    for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE', 'KADAN_ROLE_PROFILE']) delete env[name];
    t.after(() => spawnSync('tmux', ['-L', socket, 'kill-server'], {env}));
    const kadan = (...args) => spawnSync(process.execPath, [cliPath, ...args], {env, cwd, encoding: 'utf8', timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe']});
    for (const role of ['live-repo-solo-1', 'live-repo-solo-2']) {
      // 받는 쪽은 받은 글을 그대로 되비추기만 하는 cat이다(셸이면 우편 본문의 줄을 명령으로 실행한다).
      const started = kadan('start', role, '--profile', 'solo', '--cmd', 'cat', '--hidden');
      assert.equal(started.status, 0, started.err);
    }
    const first = kadan('solo', 'mail', '실제 바닥 공지');
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /받는 자유 세션 2명 \(지금 폴더 저장소\)/);
    assert.match(first.stdout, /^전달: live-repo-solo-1$/m);
    assert.match(first.stdout, /^전달: live-repo-solo-2$/m);
    const rows = readLedger(home).filter(e => e.kind === 'send');
    assert.deepEqual(rows.map(e => [e.role, e.floor]), [['live-repo-solo-1', 'tmux'], ['live-repo-solo-2', 'tmux']]);
    assert.equal(new Set(rows.map(e => e.batchId)).size, 1);
    assert.match(rows[0].batchId, /^[0-9a-f-]{36}$/);
    const screen = spawnSync('tmux', ['-L', socket, 'capture-pane', '-p', '-S', '-200', '-t', '=kadan-live-repo-solo-2:'], {env, encoding: 'utf8'});
    assert.match(screen.stdout, /실제 바닥 공지/);

    // 원장에 종료 줄 없이 세션만 사라진 경우(죽음): 다음 실행은 꺼짐으로 세고 남은 한 명에게만 보낸다.
    assert.equal(spawnSync('tmux', ['-L', socket, 'kill-session', '-t', '=kadan-live-repo-solo-1'], {env}).status, 0);
    const second = kadan('solo', 'mail', '--all', '둘째 공지');
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.match(second.stdout, /받는 자유 세션 1명 \(이 기계 전체\)/);
    assert.match(second.stdout, /제외: 꺼짐 1 · 잠듦 0 · 소속 모름 0 · 자기 자신 0$/m);
    assert.doesNotMatch(second.stdout, /live-repo-solo-1/);
    assert.equal(readLedger(home).filter(e => e.kind === 'send').length, 3);
  });

test('CLI: --help는 일괄 우편 사용법, 금지 옵션은 종료 2, 받는 사람이 없으면 종료 1, 위치 인자와 파일 표준 입력이 함께면 종료 2', () => {
  const help = cli(['--help']);
  assert.deepEqual([help.status, help.out.trim()], [0, SOLO_MAIL_USAGE]);
  const forbidden = cli(['--expect-reply', '질문']);
  assert.equal(forbidden.status, 2, forbidden.err);
  assert.match(forbidden.err, /kadan solo mail은 --expect-reply을\(를\) 받지 않는다/);
  const none = cli(['--', '--로', '시작하는', '본문']);
  assert.equal(none.status, 1, none.err);
  assert.match(none.out, /받는 자유 세션 0명 \(지금 폴더 저장소\)/);
  assert.match(none.err, /받는 자유 세션이 없다 — 보내지 않았다/);
  assert.equal(readLedger(none.home).filter(e => e.kind === 'send').length, 0);
  const file = path.join(tmp('body'), 'body.txt');
  fs.writeFileSync(file, '파일 본문\n');
  const fd = fs.openSync(file, 'r');
  try {
    const both = cli(['위치', '본문'], {stdin: fd});
    assert.equal(both.status, 2, both.err);
    assert.match(both.err, /본문이 두 곳에 있다/);
  } finally { fs.closeSync(fd); }
  const fromFile = fs.openSync(file, 'r');
  try {
    const empty = cli(['--all'], {stdin: fromFile});
    assert.equal(empty.status, 1, empty.err);
    assert.match(empty.out, /받는 자유 세션 0명 \(이 기계 전체\)/);
  } finally { fs.closeSync(fromFile); }
});
