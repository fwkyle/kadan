// 인계 마지막 단계(전환 완료 편지)가 전송 전에 보류되면 같은 finish로 이어갈 수 있어야 한다(발견 F01).
// 확실히 안 간 편지(not-sent)는 이유와 무관하게 stopped로 남아 같은 finish로 이어간다(TODO-924).
// 편지가 갔거나 갔는지 모르면 activation-pending에 두고 다시 보내지 않는다(잠긴 규칙 3). 후임이 없으면 abort로 닫는다.
// 바닥만 가짜고 전송 판정(delivery)은 운영과 같은 guardedSend가 붙인다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Handover} from '../src/handover.mjs';
import {HandoverRunner} from '../src/handover-runner.mjs';
import {handoverInProgress} from '../src/idle-roles.mjs';
import {guardedSend} from '../src/cli.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';

const FROM = 'p-감독', TO = 'p-감독-2', CHILD = 'p-작업자';
const session = role => `kadan-${role}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const failure = (code, delivery) => Object.assign(new Error(`시험 실패 ${code}`), {code, ...(delivery ? {delivery} : {})});
const HOLD = () => failure('KADAN_HUMAN_ACTIVE', 'not-sent');
const isActivation = message => message.includes('인계 전환 완료');

// f.fail(message): 바닥 전송 직전에 부른다. 오류를 돌려주면 붙이기 전에 그 오류로 멈춘다.
// f.recordFails(entry): 참이면 원장 기록이 실패한다(이미 전송한 뒤다).
// from(capture의 결과): 그 순간의 상태에서 이어간다. 배열·Map·Handover는 새로 만들어 앞 갈래와 나눠 갖지 않는다.
function fixture({startFails = false, from = null} = {}) {
  const home = from?.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-activation-'));
  const hierarchy = path.join(home, 'parents.json'), context = path.join(home, 'context.md');
  if (from) restoreTree(home, from.tree);
  else {
    fs.writeFileSync(hierarchy, JSON.stringify({비서: '@user', [FROM]: '@user', [CHILD]: FROM}));
    fs.writeFileSync(context, '승인된 범위');
  }
  const rows = from ? structuredClone(from.rows) : [
    {kind: 'start', role: FROM, session: session(FROM), panePid: 10, floor: 'tmux', cmd: 'cat', cwd: home},
    {kind: 'start', role: CHILD, session: session(CHILD), panePid: 20, floor: 'tmux', cmd: 'cat', cwd: home},
    {kind: 'send', role: FROM, session: session(FROM), taskId: 'card-a', by: '사람'}];
  const live = new Map(from?.live ?? [[session(FROM), 10], [session(CHILD), 20]]);
  const f = {home, hierarchy, context, rows, live,
    delivered: structuredClone(from?.delivered ?? []), fail: () => null, recordFails: () => false, stopFails: false, startFails};
  const record = entry => { if (f.recordFails(entry)) throw new Error('원장 기록 실패'); rows.push(entry); };
  const floor = {name: 'tmux', alive: s => live.has(s), pid: s => String(live.get(s)),
    stop: s => { if (!f.stopFails) live.delete(s); },
    send: (s, message) => { const error = f.fail(message); if (error) throw error; f.delivered.push({session: s, message}); }};
  const h = new Handover({readTable: () => new Map([[process.pid, {ppid: 1}]]), home, floor, env: {KADAN_ROLE: '비서', KADAN_HOME: home}, readEntries: () => rows, record,
    sleep: () => {}, watchAlive: () => true,
    start: role => {
      if (f.startFails) throw new Error('후임 시작 실패');
      live.set(session(role), 30);
      rows.push({kind: 'start', role, session: session(role), panePid: 30, floor: 'tmux', cmd: 'cat', cwd: home});
    },
    send: (role, message, pid) => guardedSend({floor, session: session(role), role, message, recordedPid: pid ?? live.get(session(role)),
      env: {KADAN_HOME: home}, readEntries: () => rows, record, saveBody: () => {}})});
  Object.assign(f, {h, floor});
  f.begin = () => {
    try { h.begin(FROM, {to: TO, hierarchy, context, atBoundary: true}); } catch (error) { f.beginError = error; }
    f.id = fs.readdirSync(path.join(home, 'handovers')).find(name => /^[a-f0-9-]{36}\.json$/.test(name)).slice(0, -5);
  };
  f.phase = () => h.status(f.id).phase;
  f.accept = () => {
    const receipt = path.join(home, 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({taskIds: ['card-a'], evidencePaths: [context], nextAction: '이어서'}));
    const env = h.env; h.env = {...env, KADAN_ROLE: TO};
    try { return h.accept(f.id, receipt); } finally { h.env = env; }
  };
  f.watch = () => rows.push({kind: 'hierarchy-loaded', path: hierarchy, pid: 100, hash: sha(fs.readFileSync(hierarchy))});
  f.finish = () => h.finish(f.id, {timeout: 0});
  f.activations = () => f.delivered.filter(x => isActivation(x.message)).length;
  f.childNotices = () => f.delivered.filter(x => x.session === session(CHILD)).length;
  // 전환 완료 편지 직전까지: 다음 finish가 선임을 끄고 편지를 넣는다.
  f.ready = () => { f.begin(); f.accept(); f.finish(); f.watch(); return f; };
  return f;
}

// 책임을 넘기기 전에 선임이 사라지거나(gone) 카단으로 다시 떴거나(restart) 원장에 없는 세션이 그 이름을 쓴다(stray).
const SOURCE = {
  'source-gone': f => { f.live.delete(session(FROM)); },
  // 실제 `kadan start`처럼 관계표에 줄이 없으면 다시 등록한다.
  'source-restart': (f, row = {}, pid = 11) => {
    const table = JSON.parse(fs.readFileSync(f.hierarchy, 'utf8'));
    if (!Object.hasOwn(table, FROM)) fs.writeFileSync(f.hierarchy, JSON.stringify({...table, [FROM]: f.sourceParent ?? '@user'}));
    f.live.set(session(FROM), pid);
    f.rows.push({kind: 'start', role: FROM, session: session(FROM), panePid: pid, floor: 'tmux', cmd: 'cat', cwd: f.home, ...row});
  },
  'source-stray': f => { f.live.set(session(FROM), 98); },
};
const abortGone = f => f.h.abort(f.id, {sourceGone: true});
const finishConfirmed = f => f.h.finish(f.id, {timeout: 0, activationConfirmed: true});

// 편지를 실제로 붙였는가 / 어떤 상태로 남는가 / 다시 부르면 닫히는가.
const CASES = [
  ['전송 전 보류: 사람 입력 보호', f => { f.fail = m => isActivation(m) ? HOLD() : null; }, 'not-sent', 0, 'stopped'],
  ['전송 전 보류: 기록보기 모드', f => { f.fail = m => isActivation(m) ? failure('KADAN_PANE_IN_MODE', 'not-sent') : null; }, 'not-sent', 0, 'stopped'],
  ['전송 전이지만 보류가 아님: PID 다름', f => { f.fail = m => isActivation(m) ? failure('KADAN_PID_MISMATCH', 'not-sent') : null; }, 'not-sent', 0, 'stopped'],
  ['전송 결과 불명', f => { f.fail = m => isActivation(m) ? failure('KADAN_HUMAN_ACTIVE', 'unknown') : null; }, 'unknown', 0, 'activation-pending'],
  ['전달 표시 없는 오류', f => { f.fail = m => isActivation(m) ? new Error('응답 유실') : null; }, 'unknown', 0, 'activation-pending'],
  ['전송 뒤 기록 실패', f => { f.recordFails = e => e.kind === 'send' && f.activations() === 1; }, 'sent', 1, 'activation-pending'],
];
for (const [name, arrange, delivery, attached, phase] of CASES) test(`F01 전환 완료 편지 실패 — ${name}: ${phase}`, () => {
  const f = fixture().ready();
  arrange(f);
  assert.throws(f.finish, error => { assert.equal(error.delivery, delivery); return true; });
  assert.equal(f.live.has(session(FROM)), false, '선임은 이미 꺼졌다');
  assert.equal(f.activations(), attached);
  assert.equal(f.phase(), phase);
  assert.equal(handoverInProgress(f.home, TO), true, '닫힐 때까지 후임 재우기는 막힌다');
  f.fail = () => null; f.recordFails = () => false;
  if (phase === 'activation-pending') {
    for (let i = 0; i < 3; i++) assert.throws(f.finish, /activation-pending/);
    assert.equal(f.activations(), attached, '재전송 0회');
    assert.equal(f.phase(), 'activation-pending');
    return;
  }
  assert.equal(f.finish().phase, 'complete');
  assert.equal(f.activations(), 1, '전환 완료 편지는 정확히 한 번');
  assert.equal(f.childNotices(), 1, '하위 안내까지 닫는다');
  assert.deepEqual(f.h.status(f.id).childNotices, [{role: CHILD, sent: true}]);
  assert.equal(handoverInProgress(f.home, TO), false);
  for (const kind of ['stop']) assert.equal(f.rows.filter(e => e.kind === kind && e.role === FROM).length, 1, '선임 종료 기록은 한 번');
  for (const step of ['transferred', 'complete']) assert.equal(f.rows.filter(e => e.kind === 'handover' && e.phase === step).length, 1);
  f.finish();
  assert.equal(f.activations(), 1, '닫힌 뒤 다시 불러도 보내지 않는다');
});

test('F01 보류가 여러 번 이어져도 편지는 풀린 뒤 한 번만 간다', () => {
  const f = fixture().ready();
  f.fail = m => isActivation(m) ? HOLD() : null;
  for (let i = 0; i < 3; i++) { assert.throws(f.finish, /KADAN_HUMAN_ACTIVE/); assert.equal(f.phase(), 'stopped'); }
  f.fail = () => null;
  assert.equal(f.finish().phase, 'complete');
  assert.equal(f.activations(), 1);
});

test('F01 보류로 되돌린 사이 후임이 다른 프로세스로 바뀌면 이어가지 않는다', () => {
  const f = fixture().ready();
  f.fail = m => isActivation(m) ? HOLD() : null;
  assert.throws(f.finish); f.fail = () => null;
  f.live.set(session(TO), 31);
  assert.throws(f.finish, /PID 불일치/);
  assert.equal(f.activations(), 0);
});

test('F01 자동 인계: 보류면 한 번 실패로 끝나고 다시 보내지 않으며, 수동 finish 한 번으로 닫힌다', () => {
  const f = fixture(), notices = [];
  const runner = new HandoverRunner(f.h, {notify: (target, message) => { notices.push(message); return {status: 'sent'}; },
    spawnProcess: () => Object.assign(new EventEmitter(), {pid: process.pid, unref() {}})});
  const config = runner.prepare(FROM, {notify: '@user'});
  f.begin(); runner.start(f.id, config);
  f.fail = m => isActivation(m) ? HOLD() : null;
  let step = 0;
  f.h.sleep = () => { if (++step === 1) f.accept(); else f.watch(); };
  const result = runner.run(f.id);
  assert.equal(result.status, 'failed'); assert.equal(result.phase, 'stopped');
  assert.equal(result.error.code, 'KADAN_HUMAN_ACTIVE'); assert.equal(notices.length, 1);
  assert.equal(f.activations(), 0);
  f.fail = () => null;
  assert.equal(f.finish().phase, 'complete'); assert.equal(f.activations(), 1);
});

// ---- 상태 전이 탐색 ----
// 명령과 바깥 사정을 어떤 순서로 섞어도, 전송 전 보류만으로는 닫을 명령이 없는 상태에 갇히지 않는다.
// 같은 상태(인계 단계 + 바깥 사정)는 한 번만 펼친다. 갈래마다 부모 상태를 통째로(홈의 모든 파일·원장·세션·편지) 되돌린 뒤
// 한 걸음만 가서 앞 갈래의 흔적이 섞이지 않는다. 처음부터 다시 돌리면 갈래마다 저장소를 새로 만들어 병렬에서 50초가 걸렸다.
// 닫히는지 보는 확인(replay)은 예전처럼 새 홈에서 처음부터 돌린다.
const OPS = {
  accept: f => f.accept(), finish: f => f.finish(), abort: f => f.h.abort(f.id), watch: f => f.watch(),
  'hold-on': f => { f.held = true; }, 'hold-off': f => { f.held = false; },
  'stop-broken': f => { f.stopFails = true; }, 'stop-fixed': f => { f.stopFails = false; },
  'abort-gone': abortGone, 'finish-confirmed': finishConfirmed,
  ...Object.fromEntries(Object.entries(SOURCE).map(([name, act]) => [name, f => { f.source = name.slice(7); act(f); }])),
};
const step = (f, op) => { try { OPS[op](f); f.lastError = null; } catch (error) { f.lastError = error; } return f; };
function replay(trail, options) {
  const f = fixture(options);
  f.held = Boolean(options.heldAtBegin);
  f.fail = () => f.held ? HOLD() : null;
  f.begin();
  for (const op of trail) step(f, op);
  return f;
}
function readTree(home) {
  const entries = fs.readdirSync(home, {recursive: true, withFileTypes: true});
  const paths = kept => entries.filter(kept).map(e => path.join(e.parentPath, e.name));
  return {files: new Map(paths(e => e.isFile()).map(file => [file, fs.readFileSync(file)])),
    dirs: new Set(paths(e => e.isDirectory()))};
}
function restoreTree(home, {files, dirs}) {
  const now = readTree(home);
  for (const file of now.files.keys()) if (!files.has(file)) fs.unlinkSync(file);
  // 담은 뒤 생긴 폴더는 비었으니 안쪽부터 지운다.
  for (const dir of [...now.dirs].sort().reverse()) if (!dirs.has(dir)) fs.rmdirSync(dir);
  // 담을 때 있던 폴더를 다른 갈래로 되돌리며 지웠으면 다시 만든다.
  for (const dir of dirs) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  for (const [file, bytes] of files) {
    if (!now.files.get(file)?.equals(bytes)) fs.writeFileSync(file, bytes, {mode: 0o600});
  }
}
const capture = f => ({home: f.home, tree: readTree(f.home), rows: structuredClone(f.rows), live: [...f.live],
  delivered: structuredClone(f.delivered), id: f.id, held: f.held, stopFails: f.stopFails,
  successor: f.successor, mode: f.mode, source: f.source});
function resume(from, options) {
  const f = fixture({...options, from});
  Object.assign(f, {id: from.id, held: from.held, stopFails: from.stopFails, source: from.source});
  f.fail = () => f.held ? HOLD() : null;
  return f;
}
const loadedNow = f => f.rows.some(e => e.kind === 'hierarchy-loaded' && e.hash === sha(fs.readFileSync(f.hierarchy)));
// 선임 세션의 지금 사정. 인계가 선임을 끈 뒤(stopped)에는 '없음'이 정상이다.
const sourceNow = f => !f.live.has(session(FROM)) ? 'gone' : f.source === undefined ? 'same' : f.source;
test('F01·TODO-962 상태 전이 탐색: 전송 전 보류와 선임의 죽음·재시작을 어디에 끼워도 닫는 명령이 남는다', t => {
  const reached = new Map(), allowed = new Map();
  for (const options of [{}, {heldAtBegin: true}, {startFails: true}]) {
    const seen = new Set(), queue = [{trail: [], from: null}];
    while (queue.length) {
      const {trail, from} = queue.shift();
      const f = from ? step(resume(from, options), trail.at(-1)) : replay(trail, options);
      const state = f.h.status(f.id), label = `${JSON.stringify(options)} ${trail.join('→')}`;
      const key = JSON.stringify([state.phase, Boolean(state.error), f.held, f.stopFails, loadedNow(f), sourceNow(f),
        Object.hasOwn(JSON.parse(fs.readFileSync(f.hierarchy, 'utf8')), FROM)]);
      if (seen.has(key)) continue;
      seen.add(key); reached.set(state.phase, (reached.get(state.phase) ?? 0) + 1);
      assert.notEqual(state.phase, 'activation-pending', `보류만으로 전송 불명 상태에 남지 않는다: ${label}`);
      const closed = ['complete', 'aborted'].includes(state.phase);
      assert.equal(handoverInProgress(f.home, FROM), !closed, `재우기 판정: ${label}`);
      assert.ok(f.activations() <= 1, `편지 중복: ${label}`);
      if (state.phase === 'complete') assert.equal(f.activations(), 1, label);
      if (state.phase === 'aborted') assert.equal(f.activations(), 0, label);
      // 사정이 풀리면 abort 또는 finish로 닫힌다.
      if (!closed) {
        const aborts = (...more) => replay([...trail, ...more], options).phase() === 'aborted';
        const finishes = (...more) => replay([...trail, ...more, 'hold-off', 'stop-fixed', 'accept', 'finish', 'watch', 'finish'], options);
        const canAbort = aborts('abort'), canGone = aborts('abort-gone');
        const done = finishes(), canFinish = done.phase() === 'complete';
        const by = [...(canAbort ? ['abort'] : []), ...(canGone ? ['abort --source-gone'] : []), ...(canFinish ? ['finish'] : [])];
        // 그대로는 못 닫으면(원장에 없는 세션이 선임 이름을 씀) 그 세션을 끝내고 닫는다.
        if (!by.length && aborts('source-gone', 'abort-gone')) by.push('선임 세션 끝내기+abort --source-gone');
        if (!by.length && finishes('source-gone').phase() === 'complete') by.push('선임 세션 끝내기+finish');
        assert.ok(by.length, `닫을 명령이 없음: ${label} (${state.phase})`);
        if (canFinish) assert.equal(done.activations(), 1, `닫은 뒤 편지 한 번: ${label}`);
        const cell = `${state.phase} / ${sourceNow(f)}`, row = allowed.get(cell) ?? new Set();
        for (const command of by) row.add(command);
        allowed.set(cell, row);
      }
      const here = capture(f);
      for (const op of Object.keys(OPS)) queue.push({trail: [...trail, op], from: here});
    }
  }
  t.diagnostic(`닿은 상태: ${JSON.stringify(Object.fromEntries(reached))}`);
  const GONE = ['abort --source-gone'], KILL = '선임 세션 끝내기';
  assert.deepEqual(Object.fromEntries([...allowed].map(([cell, set]) => [cell, [...set].sort()])), {
    'preparing / same': ['abort'],
    ...Object.fromEntries(['prepared', 'accepted', 'routes-pending'].map(phase => [`${phase} / same`, ['abort', 'finish']])),
    // 책임을 넘기기 전에 선임이 사라졌거나 다시 떴으면 새 옵션으로만 닫힌다. 원장에 없는 세션은 먼저 끝낸다.
    ...Object.fromEntries(['preparing', 'prepared', 'accepted', 'routes-pending'].flatMap(phase => [
      [`${phase} / gone`, GONE], [`${phase} / restart`, GONE], [`${phase} / stray`, [`${KILL}+abort --source-gone`]]])),
    // 책임을 넘긴 뒤에는 선임이 이미 꺼졌어도 finish가 이어간다. 끄기 전에 다시 뜬 선임은 끝낸 뒤 finish다.
    'transferred / same': ['finish'], 'transferred / gone': ['finish'],
    'transferred / restart': [`${KILL}+finish`], 'transferred / stray': [`${KILL}+finish`],
    'stopped / gone': ['finish'], 'stopped / restart': ['finish'], 'stopped / stray': ['finish'],
  });
});

// ---- 책임을 넘긴 뒤 후임이 이상해진 인계 닫기(TODO-924) ----
const works = f => new WorkStore(f.home);
const makeWork = (f, id, owner, status = 'open') => {
  const w = works(f).create({key: `demo/${id}`, title: id, goal: '목표', scope: '범위', acceptance: '조건', owner, repoPath: f.home});
  const change = (action, fields) => works(f).change(w.key, action, fields, {revision: w.revision, by: owner, note: '시험'});
  if (status === 'hold') change('update', {status});
  if (status === 'cancelled') change('cancel', {result: '그만둠'});
};
const SUCCESSOR = {
  gone: f => { f.live.delete(session(TO)); },
  // 원장에 남은 정상 재시작.
  restart: (f, row = {}, pid = 31) => {
    f.live.set(session(TO), pid);
    f.rows.push({kind: 'start', role: TO, session: session(TO), panePid: pid, floor: 'tmux', cmd: 'cat', cwd: f.home, ...row});
  },
  stray: f => { f.live.set(session(TO), 99); },
};
const LETTER = {
  ok: () => null, hold: HOLD, mismatch: () => failure('KADAN_PID_MISMATCH', 'not-sent'),
  unknown: () => failure('KADAN_X', 'unknown'), unmarked: () => new Error('응답 유실'),
};
const letter = (f, mode) => { f.fail = m => isActivation(m) ? LETTER[mode]() : null; };
// 전환은 확정됐고 편지는 아직 안 간 세 상태.
const REACH = {
  transferred: f => { f.stopFails = true; assert.throws(f.finish, /종료 미확인/); f.stopFails = false; },
  stopped: f => { letter(f, 'hold'); assert.throws(f.finish); letter(f, 'ok'); },
  'activation-pending': f => { letter(f, 'unknown'); assert.throws(f.finish); letter(f, 'ok'); },
};

for (const phase of ['transferred', 'stopped']) test(`TODO-924 ${phase}: 후임이 카단으로 다시 떴으면 finish가 새 세대에 편지를 한 번 보내고 닫는다`, () => {
  const f = fixture().ready();
  REACH[phase](f); assert.equal(f.phase(), phase);
  SUCCESSOR.gone(f); assert.throws(f.finish, /PID 불일치/); assert.equal(f.phase(), phase);
  SUCCESSOR.restart(f);
  assert.equal(f.finish().phase, 'complete');
  assert.deepEqual([f.activations(), f.childNotices(), f.h.status(f.id).newPid], [1, 1, '31']);
  f.finish(); assert.equal(f.activations(), 1);
});
test('TODO-924 원장으로 확인되지 않는 후임 세대에는 보내지 않는다', () => {
  for (const [name, act] of Object.entries({
    '원장에 없는 PID': SUCCESSOR.stray,
    '마지막 기록이 stop': f => { SUCCESSOR.restart(f); f.rows.push({kind: 'stop', role: TO, session: session(TO)}); },
    '자유 세션': f => SUCCESSOR.restart(f, {roleProfile: 'solo'}),
    '다른 바닥': f => SUCCESSOR.restart(f, {floor: 'herdr'}),
  })) for (const phase of ['transferred', 'stopped']) {
    const f = fixture().ready(); REACH[phase](f); act(f);
    assert.throws(f.finish, /PID 불일치/, name);
    assert.deepEqual([f.phase(), f.activations()], [phase, 0], name);
    assert.throws(() => f.h.abort(f.id), /후임이 살아 있어/, `${name}: 살아 있는 세션을 두고 닫지 않는다`);
  }
  // 전환 전에는 다시 뜬 후임을 받지 않는다: 인수 확인을 한 세대가 아니다(abort로 닫는다).
  const f = fixture(); f.begin(); f.accept(); SUCCESSOR.restart(f);
  assert.throws(f.finish, /PID 불일치/);
  assert.equal(f.h.abort(f.id).phase, 'aborted');
});
test('TODO-924 전송 도중 끊긴 인계(activation-pending만 저장됨)와 옛 상태 파일은 모름이라 다시 보내지 않는다', () => {
  const f = fixture().ready(); REACH.stopped(f);
  const file = path.join(f.home, 'handovers', `${f.id}.json`);
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), phase: 'activation-pending'}));
  for (const act of [() => {}, SUCCESSOR.restart]) {
    act(f);
    assert.throws(f.finish, /activation-pending.*다시 보내지 않는다/);
    assert.throws(() => f.h.abort(f.id), /후임이 살아 있어/);
  }
  assert.equal(f.activations(), 0);
  SUCCESSOR.gone(f);
  assert.equal(f.h.abort(f.id).phase, 'aborted');
  assert.equal(f.activations(), 0);
});
for (const phase of Object.keys(REACH)) test(`TODO-924 ${phase}: 후임 세션이 없으면 abort가 "후임 없이 닫음"으로 닫고 남은 자리를 알린다`, () => {
  const f = fixture().ready();
  makeWork(f, 'open', FROM); makeWork(f, 'hold', FROM, 'hold'); makeWork(f, 'closed', FROM, 'cancelled');
  makeWork(f, 'other', '다른-감독');
  REACH[phase](f); SUCCESSOR.gone(f);
  // 업무는 확정보다 먼저 만들어졌다. 가짜 원장 줄에는 시각이 없어 확정 줄이 늘 뒤로 읽힌다.
  const table = fs.readFileSync(f.hierarchy, 'utf8'), sent = f.delivered.length, senior = f.live.has(session(FROM));
  assert.equal(senior, phase === 'transferred');
  const s = f.h.abort(f.id);
  assert.equal(s.phase, 'aborted');
  assert.deepEqual(s.closedWithoutSuccessor, {sourceAlive: senior,
    hierarchy: {successorParent: '@user', children: [CHILD], sourceListed: false}, ownerlessWorks: ['demo/hold', 'demo/open']});
  for (const part of ['후임 없이 닫음', TO, CHILD, 'demo/open', 'demo/hold', '--source-ended']) {
    assert.ok(s.warning.includes(part), `${part}: ${s.warning}`);
  }
  assert.match(s.warning, senior ? /아직 살아 있음/ : /꺼진 채/);
  assert.equal(fs.readFileSync(f.hierarchy, 'utf8'), table, '관계표는 고치지 않는다');
  assert.equal(f.live.has(session(FROM)), senior, '선임을 끄지도 되살리지도 않는다');
  assert.equal(f.delivered.length, sent, '아무 편지도 보내지 않는다');
  const rows = f.rows.filter(e => e.kind === 'handover' && e.phase === 'aborted');
  assert.deepEqual(rows.map(e => [e.from, e.to, e.withoutSuccessor]), [[FROM, TO, true]]);
  assert.equal(handoverInProgress(f.home, TO), false);
  f.h.abort(f.id); assert.throws(f.finish, /aborted/);
  assert.equal(f.rows.filter(e => e.phase === 'aborted').length, 1, '다시 불러도 한 번만 적는다');
});
// 저장·원장·관계표가 그대로인지 본 뒤, 같은 명령이 나중에 되는지도 본다.
const refusesToClose = (f, phase, pattern) => {
  const table = fs.readFileSync(f.hierarchy, 'utf8'), rows = f.rows.length, state = f.h.status(f.id);
  assert.throws(() => f.h.abort(f.id), pattern);
  assert.deepEqual([f.phase(), f.rows.length, fs.readFileSync(f.hierarchy, 'utf8')], [phase, rows, table]);
  assert.deepEqual(f.h.status(f.id), state, '상태 파일도 그대로다');
};
const listing = result => ({strict}) => tmuxFloor.list({strict, run: () => ({stdout: '', stderr: '', ...result})});
for (const phase of Object.keys(REACH)) test(`TODO-964 ${phase}: tmux 조회가 실패하면 후임이 없다고 보지 않고 거절한다. 서버가 없으면 닫는다`, () => {
  for (const [name, result] of Object.entries({
    '권한 없음': {status: 1, stderr: 'error connecting to /tmp/x (Permission denied)'},
    '이유 없는 실패': {status: 1}, '시간 초과': {status: null, signal: 'SIGTERM'},
    '실행 못 함': {status: null, error: new Error('spawnSync tmux ENOENT')},
  })) {
    const f = fixture().ready(); REACH[phase](f); SUCCESSOR.gone(f);
    f.floor.list = listing(result);
    refusesToClose(f, phase, /tmux 세션 목록 조회 실패: 생존 상태 모름/);
    f.floor.list = listing({status: 0, stdout: `${session(CHILD)}\t0\t1\t20\n`});
    assert.equal(f.h.abort(f.id).phase, 'aborted', `${name}: 조회가 되면 같은 명령으로 닫힌다`);
  }
  for (const stderr of ['no server running on /tmp/x', 'error connecting to /tmp/x (No such file or directory)']) {
    const f = fixture().ready(); REACH[phase](f); SUCCESSOR.gone(f);
    f.floor.list = listing({status: 1, stderr});
    assert.equal(f.h.abort(f.id).phase, 'aborted', stderr);
  }
  // 이름 조회는 실패했지만 목록에는 후임이 있다: 살아 있는 것이다.
  const f = fixture().ready(); REACH[phase](f); SUCCESSOR.gone(f);
  f.floor.list = listing({status: 0, stdout: `${session(TO)}\t0\t1\t30\n`});
  refusesToClose(f, phase, /후임이 살아 있어 닫지 않는다/);
});
for (const phase of Object.keys(REACH)) test(`TODO-964 ${phase}: 확인과 저장 사이에 후임이 뜨면 닫지 않는다`, () => {
  const f = fixture().ready(); REACH[phase](f); SUCCESSOR.gone(f);
  const read = f.h.readWorks;
  f.h.readWorks = () => { SUCCESSOR.restart(f, {}, 31); f.rows.pop(); return read(); };
  refusesToClose(f, phase, /후임이 살아 있어 닫지 않는다/);
  assert.equal(f.live.get(session(TO)), 31, '뜬 후임은 그대로 둔다');
});
test('TODO-924 업무·관계표를 읽지 못해도 닫고, 모른다고 알린다', () => {
  const f = fixture().ready(); REACH.stopped(f); SUCCESSOR.gone(f);
  f.h.readWorks = () => { throw new Error('업무 이력 손상'); };
  fs.writeFileSync(f.hierarchy, '{');
  const s = f.h.abort(f.id);
  assert.deepEqual([s.phase, s.closedWithoutSuccessor.hierarchy, s.closedWithoutSuccessor.ownerlessWorks], ['aborted', null, null]);
  assert.match(s.warning, /관계표를 읽지 못함/); assert.match(s.warning, /업무 목록을 읽지 못함/);
});

// ---- 책임을 넘기기 전에 선임이 사라진 인계(TODO-962) ----
const BEFORE = {
  preparing: () => { const f = fixture({startFails: true}); f.begin(); return f; },
  prepared: () => { const f = fixture(); f.begin(); return f; },
  accepted: () => { const f = fixture(); f.begin(); f.accept(); return f; },
  'routes-pending': () => { const f = fixture(); f.begin(); f.accept(); f.finish(); return f; },
};
const TABLE = {비서: '@user', [FROM]: '@user', [CHILD]: FROM};
for (const phase of Object.keys(BEFORE)) for (const name of ['source-gone', 'source-restart']) {
  test(`TODO-962 ${phase}: 선임이 ${name === 'source-gone' ? '사라지면' : '새 PID로 다시 뜨면'} 옵션 없는 명령은 거절하고 abort --source-gone만 닫는다`, () => {
    const f = BEFORE[phase](); SOURCE[name](f); assert.equal(f.phase(), phase);
    const sent = f.delivered.length, live = [...f.live];
    assert.throws(() => f.h.abort(f.id), /PID 불일치.*--source-gone/);
    assert.throws(f.finish, phase === 'accepted' || phase === 'routes-pending' ? /PID 불일치/ : /인수 확인 전/);
    assert.equal(f.phase(), phase);
    assert.equal(handoverInProgress(f.home, FROM), true);
    const s = abortGone(f), restarted = name === 'source-restart';
    assert.deepEqual([s.phase, f.phase()], ['aborted', 'aborted']);
    assert.deepEqual({...f.h.status(f.id).sourceGone, at: 0}, {by: '비서', at: 0, restarted});
    assert.ok(Number.isFinite(Date.parse(s.sourceGone.at)));
    const rows = f.rows.filter(e => e.kind === 'handover' && e.phase === 'aborted');
    assert.deepEqual(rows.map(e => [e.from, e.to, e.sourceGone]), [[FROM, TO, s.sourceGone]]);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.hierarchy, 'utf8')), TABLE, '관계표는 준비 때 그대로다');
    assert.deepEqual([...f.live], live, '세션을 끄거나 띄우지 않는다');
    // 준비를 마친 후임에게만 중단을 한 번 알린다(KDN-TODO-540).
    const told = f.delivered.slice(sent);
    assert.deepEqual(told.map(x => x.session), phase === 'preparing' ? [] : [session(TO)]);
    assert.ok(told.every(x => x.message.includes('인계 중단: ')));
    assert.equal(f.rows.some(e => e.phase === 'transferred'), false, '책임은 선임에게 남는다');
    assert.ok(s.warning.includes(restarted ? '다시 떠 있는 선임' : `kadan swap ${FROM} --source-ended --to <새 후임>`), s.warning);
    assert.equal(handoverInProgress(f.home, FROM), false);
    abortGone(f);
    assert.equal(f.delivered.length, sent + told.length, '다시 불러도 더 보내지 않는다');
    assert.equal(f.rows.filter(e => e.phase === 'aborted').length, 1, '다시 불러도 한 번만 적는다');
    // 같은 선임으로 새 인계를 시작할 수 있다.
    f.startFails = false;
    const again = f.h.begin(FROM, {to: 'p-감독-3', hierarchy: f.hierarchy, context: f.context, atBoundary: true, sourceEnded: !restarted});
    assert.deepEqual([again.phase, again.from], ['prepared', FROM]);
  });
}
test('TODO-962 선임이 그대로 살아 있거나 원장으로 확인되지 않으면 --source-gone도 닫지 않는다', () => {
  for (const [phase, reach] of Object.entries(BEFORE)) {
    const f = reach();
    assert.throws(() => abortGone(f), /선임이 살아 있음.*옵션 없이/, phase);
    for (const [name, act] of Object.entries({
      '원장에 없는 PID': SOURCE['source-stray'],
      '마지막 기록이 stop': x => { SOURCE['source-restart'](x); x.rows.push({kind: 'stop', role: FROM, session: session(FROM)}); },
      '다른 바닥': x => SOURCE['source-restart'](x, {floor: 'herdr'}),
      '자유 세션': x => SOURCE['source-restart'](x, {roleProfile: 'solo'}),
    })) {
      const g = reach(); act(g);
      assert.throws(() => abortGone(g), /원장으로 확인되지 않는 세션/, `${phase} ${name}`);
      assert.equal(g.phase(), phase);
    }
  }
});
test('TODO-962 책임을 넘긴 뒤의 단계에서는 --source-gone을 거절하고 아무것도 바꾸지 않는다', () => {
  const reach = {...REACH, complete: f => f.finish()};
  for (const [phase, act] of Object.entries(reach)) for (const gone of [false, true]) {
    const f = fixture().ready(); act(f); if (gone) SUCCESSOR.gone(f);
    const rows = f.rows.length;
    assert.throws(() => abortGone(f), /--source-gone은 책임 이전 전에만/, phase);
    assert.deepEqual([f.phase(), f.rows.length], [phase, rows]);
  }
});
test('TODO-962 관계표 충돌이면 --source-gone도 원복하지 않고 거절한다', () => {
  const f = BEFORE['routes-pending'](); SOURCE['source-gone'](f);
  const table = JSON.stringify({비서: '@user', [TO]: '비서', [CHILD]: TO});
  fs.writeFileSync(f.hierarchy, table);
  assert.throws(() => abortGone(f), /관계표 충돌.*자동 원복 금지/);
  assert.deepEqual([f.phase(), fs.readFileSync(f.hierarchy, 'utf8')], ['routes-pending', table]);
});
test('TODO-962 routes-pending: 다시 뜬 선임의 재등록 줄은 --source-gone일 때, 다른 줄이 그대로일 때만 되돌린다', () => {
  const table = f => JSON.parse(fs.readFileSync(f.hierarchy, 'utf8'));
  const edit = (f, change) => { const t = table(f); change(t); fs.writeFileSync(f.hierarchy, JSON.stringify(t)); };
  // 다시 떴다가 또 죽어 줄만 남아도 닫힌다. 그 사이 붙은 다른 줄은 그대로 둔다.
  const f = BEFORE['routes-pending'](); SOURCE['source-restart'](f); SOURCE['source-gone'](f);
  assert.deepEqual(table(f), {비서: '@user', [TO]: '@user', [CHILD]: TO, [FROM]: '@user'});
  edit(f, t => { t['새-작업자'] = FROM; t['다른-작업자'] = '비서'; });
  assert.throws(() => f.h.abort(f.id), /PID 불일치/);
  assert.equal(abortGone(f).phase, 'aborted');
  assert.deepEqual(table(f), {...TABLE, '새-작업자': FROM, '다른-작업자': '비서'});
  for (const [name, change] of Object.entries({
    '선임 상위가 다름': t => { t[FROM] = '비서'; },
    '후임 상위가 바뀜': t => { t[TO] = '비서'; },
    '후임 줄이 없어짐': t => { delete t[TO]; t[CHILD] = '비서'; },
    '옮긴 하위가 바뀜': t => { t[CHILD] = '비서'; },
  })) {
    const g = BEFORE['routes-pending'](); SOURCE['source-restart'](g); edit(g, change);
    const text = fs.readFileSync(g.hierarchy, 'utf8');
    assert.throws(() => abortGone(g), /관계표 충돌\(선임 줄이 다시 생김\): 자동 원복 금지/, name);
    assert.deepEqual([g.phase(), fs.readFileSync(g.hierarchy, 'utf8')], ['routes-pending', text], name);
  }
  // 선임이 그대로 살아 있는데 줄만 다시 생긴 표는 옵션 없는 abort가 지금처럼 거절한다.
  const h = BEFORE['routes-pending'](); edit(h, t => { t[FROM] = '@user'; });
  assert.throws(() => h.h.abort(h.id), /관계표 충돌\(선임 줄이 다시 생김\)/);
});
test('TODO-962 이미 끝난 선임으로 시작한 인계(--source-ended)도 선임이 다시 나타나면 --source-gone으로 닫는다', () => {
  const f = fixture(); SOURCE['source-gone'](f);
  f.h.begin(FROM, {to: TO, hierarchy: f.hierarchy, context: f.context, atBoundary: true, sourceEnded: true});
  f.id = fs.readdirSync(path.join(f.home, 'handovers')).find(name => /^[a-f0-9-]{36}\.json$/.test(name)).slice(0, -5);
  SOURCE['source-restart'](f);
  assert.throws(() => f.h.abort(f.id), /다시 나타남.*--source-gone/);
  assert.equal(abortGone(f).phase, 'aborted');
});

// ---- 편지가 갔는지 모르는 인계를 사람이 도착을 확인하고 닫기(TODO-963) ----
const PENDING = {
  '전송 뒤 기록 실패': [f => { f.recordFails = e => e.kind === 'send' && f.activations() === 1; assert.throws(f.finish); f.recordFails = () => false; }, 1],
  '전송 결과 불명': [REACH['activation-pending'], 0],
};
for (const [name, [reach, attached]] of Object.entries(PENDING)) test(`TODO-963 ${name}: 옵션 없는 명령은 거절하고 finish --activation-confirmed만 다시 보내지 않고 닫는다`, () => {
  const f = fixture().ready(); reach(f);
  assert.throws(f.finish, /activation-pending.*다시 보내지 않는다.*--activation-confirmed/);
  assert.throws(() => f.h.abort(f.id), /후임이 살아 있어.*--activation-confirmed/);
  assert.deepEqual([f.phase(), f.activations(), f.childNotices()], ['activation-pending', attached, 0]);
  const s = finishConfirmed(f);
  assert.deepEqual([s.phase, f.activations(), f.childNotices()], ['complete', attached, 1], '전환 완료 편지 재전송 0회, 하위 안내 1회');
  assert.deepEqual(f.h.status(f.id).childNotices, [{role: CHILD, sent: true}]);
  assert.equal(s.activationConfirmed.by, '비서'); assert.ok(Number.isFinite(Date.parse(s.activationConfirmed.at)));
  assert.deepEqual(f.h.status(f.id).activationConfirmed, s.activationConfirmed);
  const rows = f.rows.filter(e => e.kind === 'handover' && e.phase === 'complete');
  assert.deepEqual(rows.map(e => [e.from, e.to, e.activationConfirmed]), [[FROM, TO, s.activationConfirmed]]);
  assert.equal(handoverInProgress(f.home, TO), false);
  assert.throws(() => finishConfirmed(f), /activation-pending에서만/); f.finish();
  assert.deepEqual([f.activations(), f.childNotices()], [attached, 1], '닫힌 뒤 다시 불러도 보내지 않는다');
});
test('TODO-963 정상으로 닫힌 인계에는 확인 기록이 없다', () => {
  const f = fixture().ready(); f.finish();
  assert.equal('activationConfirmed' in f.h.status(f.id), false);
  assert.equal(f.rows.some(e => 'activationConfirmed' in e), false);
});
test('TODO-963 --activation-confirmed 거절: 다른 단계·후임 소실·다른 세대·선임 자기 실행', () => {
  const reach = {prepared: BEFORE.prepared, accepted: BEFORE.accepted, 'routes-pending': BEFORE['routes-pending'],
    ...Object.fromEntries(['transferred', 'stopped'].map(phase => [phase, () => { const f = fixture().ready(); REACH[phase](f); return f; }])),
    complete: () => { const f = fixture().ready(); f.finish(); return f; }};
  for (const [phase, make] of Object.entries(reach)) {
    const f = make(), sent = f.delivered.length;
    assert.throws(() => finishConfirmed(f), /--activation-confirmed는 activation-pending에서만/, phase);
    assert.deepEqual([f.phase(), f.delivered.length], [phase, sent]);
  }
  for (const act of Object.values(SUCCESSOR)) {
    const f = fixture().ready(); REACH['activation-pending'](f); act(f);
    const sent = f.delivered.length;
    assert.throws(() => finishConfirmed(f), /PID 불일치/);
    assert.deepEqual([f.phase(), f.delivered.length], ['activation-pending', sent]);
  }
  const f = fixture().ready(); REACH['activation-pending'](f);
  f.live.set(session(FROM), 10); // 같은 이름 세션이 다시 떠 있고 그 안에서 부른 경우
  f.h.readTable = () => new Map([[process.pid, {ppid: 10}], [10, {ppid: 1}]]);
  assert.throws(() => finishConfirmed(f), /선임 자기 종료 금지/);
  assert.equal(f.phase(), 'activation-pending');
});
test('TODO-963 하위 안내 도중 끊긴 인계를 확인으로 닫아도 이미 보냈거나 갔는지 모르는 하위에게는 다시 보내지 않는다', () => {
  for (const cut of ['보내기 전', '보낸 뒤']) {
    const f = fixture().ready(), send = f.h.send;
    // 전환 완료 편지는 갔고 하위 안내에서 프로세스가 끊긴다: 상태 저장까지 막아 되돌리는 처리가 돌지 못하게 한다.
    f.h.send = (role, ...rest) => {
      if (role !== CHILD) return send(role, ...rest);
      if (cut === '보낸 뒤') send(role, ...rest);
      f.h.save = () => { throw new Error('프로세스 끊김'); };
      throw new Error('프로세스 끊김');
    };
    assert.throws(f.finish, /프로세스 끊김/);
    delete f.h.save; f.h.send = send;
    assert.equal(f.phase(), 'activation-pending', cut);
    const s = finishConfirmed(f);
    assert.deepEqual([s.phase, f.activations(), f.childNotices()], ['complete', 1, cut === '보낸 뒤' ? 1 : 0], cut);
    assert.deepEqual(s.childNotices.map(x => [x.role, x.sent]), [[CHILD, false]], cut);
    assert.match(s.childNotices[0].error, /모름/);
  }
});
test('TODO-962·963 자동 인계 프로그램은 확인 옵션을 쓰지 않는다', () => {
  const start = () => {
    const f = fixture();
    const runner = new HandoverRunner(f.h, {notify: () => ({status: 'sent'}),
      spawnProcess: () => Object.assign(new EventEmitter(), {pid: process.pid, unref() {}})});
    const config = runner.prepare(FROM, {notify: '@user'});
    f.begin(); runner.start(f.id, config);
    return {f, runner};
  };
  const pending = start();
  letter(pending.f, 'unknown');
  let turn = 0;
  pending.f.h.sleep = () => { if (++turn === 1) pending.f.accept(); else pending.f.watch(); };
  assert.equal(pending.runner.run(pending.f.id).status, 'failed');
  assert.equal(pending.f.phase(), 'activation-pending');
  const gone = start();
  gone.f.h.sleep = () => SOURCE['source-gone'](gone.f);
  assert.equal(gone.runner.run(gone.f.id).status, 'failed');
  assert.equal(gone.f.phase(), 'prepared');
});

// 전환이 확정된 뒤의 모든 (단계 × 후임 사정)에서 무엇이 닫는지. 편지 결과와 후임 사정을 어떤 순서로 섞어도 표는 같다.
test('TODO-924 상태 전이 탐색: 책임을 넘긴 뒤에도 닫는 명령이 없는 상태는 없고 편지는 많아야 한 번이다', t => {
  const steps = {finish: f => f.finish(), abort: f => f.h.abort(f.id), 'finish --activation-confirmed': finishConfirmed,
    'abort --source-gone': abortGone,
    ...Object.fromEntries(Object.entries(SUCCESSOR).map(([name, act]) => [name, f => { f.successor = name; act(f); }])),
    ...Object.fromEntries(Object.keys(LETTER).map(mode => [`letter-${mode}`, f => { f.mode = mode; letter(f, mode); }])),
    'record-broken': f => { f.mode = 'sent'; letter(f, 'ok'); f.recordFails = e => e.kind === 'send' && f.activations() === 1; },
    'stop-broken': f => { f.stopFails = true; }, 'stop-fixed': f => { f.stopFails = false; }};
  // 부모 상태를 통째로 되돌린 뒤 이어서 간다(위 F01 탐색과 같은 방식). 처음부터 다시 돌리면 40초가 걸렸다.
  // 편지 사정(fail·recordFails)은 함수라 담아 둘 수 없어 mode로 다시 건다.
  const run = (from, ...names) => {
    const f = fixture({from});
    Object.assign(f, {id: from.id, successor: from.successor, stopFails: from.stopFails});
    steps[from.mode === 'sent' ? 'record-broken' : `letter-${from.mode}`](f);
    for (const step of names) {
      if (step.startsWith('letter-')) f.recordFails = () => false;
      try { steps[step](f); } catch { /* 거절도 한 걸음이다 */ }
    }
    return f;
  };
  const closes = (from, ...more) => {
    const f = run(from, 'letter-ok', 'stop-fixed', ...more);
    return ['complete', 'aborted'].includes(f.phase()) ? f : null;
  };
  const start = capture(Object.assign(fixture().ready(), {successor: 'same', mode: 'ok'}));
  const seen = new Set(), queue = [{trail: [], from: start}], table = new Map();
  while (queue.length) {
    const {trail, from} = queue.shift(), f = run(from, ...trail.slice(-1)), phase = f.phase(), label = trail.join('→');
    const key = JSON.stringify([phase, f.successor, f.mode, f.stopFails, f.activations()]);
    if (seen.has(key)) continue;
    seen.add(key);
    const here = capture(f); // 아래 닫기 확인이 같은 홈을 쓰므로 먼저 담는다
    assert.ok(f.activations() <= 1 && f.childNotices() <= 1, `편지 중복: ${label}`);
    if (['complete', 'aborted'].includes(phase)) {
      const again = run(here, 'letter-ok', 'finish', 'finish --activation-confirmed', 'abort', 'abort --source-gone');
      assert.deepEqual([again.phase(), again.activations()], [phase, f.activations()], `닫힌 뒤 그대로: ${label}`);
      continue;
    }
    if (phase !== 'routes-pending') {
      const by = ['finish', 'abort', 'finish --activation-confirmed', 'abort --source-gone'].filter(command => closes(here, command));
      // 그대로는 못 닫으면 세션을 끝내고 abort, 또는 후임을 정상 재시작하고 finish.
      if (!by.length) {
        if (closes(here, 'gone', 'abort')) by.push('gone+abort');
        if (closes(here, 'restart', 'finish')) by.push('restart+finish');
      }
      assert.ok(by.length, `닫을 명령이 없음: ${label} (${phase})`);
      const done = closes(here, 'restart', 'finish');
      if (done && phase !== 'activation-pending') assert.equal(done.activations(), 1, `닫은 뒤 편지 한 번: ${label}`);
      const cell = `${phase} / ${f.successor}`, value = by.join(', ');
      assert.equal(table.get(cell) ?? value, value, `같은 상태는 같은 명령이 닫는다: ${label}`);
      table.set(cell, value);
    }
    for (const step of Object.keys(steps)) queue.push({trail: [...trail, step], from: here});
  }
  t.diagnostic(`상태 ${seen.size}개`);
  assert.deepEqual(Object.fromEntries([...table].sort()), Object.fromEntries([
    ...['transferred', 'stopped'].flatMap(p => [[`${p} / same`, 'finish'], [`${p} / restart`, 'finish'], [`${p} / gone`, 'abort'],
      [`${p} / stray`, 'gone+abort, restart+finish']]),
    // 갔는지 모르는 편지: 옵션 없는 명령은 다시 보내지도 닫지도 않는다. 인수한 후임이 그대로면 사람이 도착을 확인하고 닫고,
    // 다른 세대면 후임 세션이 끝나야 abort로 닫힌다.
    ['activation-pending / same', 'finish --activation-confirmed'],
    ...['restart', 'stray'].map(x => [`activation-pending / ${x}`, 'gone+abort']), ['activation-pending / gone', 'abort'],
  ].sort(([a], [b]) => a < b ? -1 : 1)));
});
