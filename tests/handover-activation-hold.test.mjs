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
  if (from) restoreFiles(home, from.files);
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
    delivered: structuredClone(from?.delivered ?? []), fail: () => null, recordFails: () => false, stopFails: false};
  const record = entry => { if (f.recordFails(entry)) throw new Error('원장 기록 실패'); rows.push(entry); };
  const floor = {name: 'tmux', alive: s => live.has(s), pid: s => String(live.get(s)),
    stop: s => { if (!f.stopFails) live.delete(s); },
    send: (s, message) => { const error = f.fail(message); if (error) throw error; f.delivered.push({session: s, message}); }};
  const h = new Handover({home, floor, env: {KADAN_ROLE: '비서', KADAN_HOME: home}, readEntries: () => rows, record,
    sleep: () => {}, watchAlive: () => true,
    start: role => {
      if (startFails) throw new Error('후임 시작 실패');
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
const readFiles = home => new Map(fs.readdirSync(home, {recursive: true, withFileTypes: true}).filter(e => e.isFile())
  .map(e => path.join(e.parentPath, e.name)).map(file => [file, fs.readFileSync(file)]));
function restoreFiles(home, files) {
  const now = readFiles(home);
  for (const file of now.keys()) if (!files.has(file)) fs.unlinkSync(file);
  for (const [file, bytes] of files) if (!now.get(file)?.equals(bytes)) fs.writeFileSync(file, bytes, {mode: 0o600});
}
const capture = f => ({home: f.home, files: readFiles(f.home), rows: structuredClone(f.rows), live: [...f.live],
  delivered: structuredClone(f.delivered), id: f.id, held: f.held, stopFails: f.stopFails,
  successor: f.successor, mode: f.mode});
function resume(from, options) {
  const f = fixture({...options, from});
  Object.assign(f, {id: from.id, held: from.held, stopFails: from.stopFails});
  f.fail = () => f.held ? HOLD() : null;
  return f;
}
const loadedNow = f => f.rows.some(e => e.kind === 'hierarchy-loaded' && e.hash === sha(fs.readFileSync(f.hierarchy)));
test('F01 상태 전이 탐색: 전송 전 보류를 어디에 끼워도 닫는 명령이 남는다', t => {
  const reached = new Map(), allowed = new Map();
  for (const options of [{}, {heldAtBegin: true}, {startFails: true}]) {
    const seen = new Set(), queue = [{trail: [], from: null}];
    while (queue.length) {
      const {trail, from} = queue.shift();
      const f = from ? step(resume(from, options), trail.at(-1)) : replay(trail, options);
      const state = f.h.status(f.id), label = `${JSON.stringify(options)} ${trail.join('→')}`;
      const key = JSON.stringify([state.phase, Boolean(state.error), f.held, f.stopFails, loadedNow(f)]);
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
        const canAbort = replay([...trail, 'abort'], options).phase() === 'aborted';
        const done = replay([...trail, 'hold-off', 'stop-fixed', 'accept', 'finish', 'watch', 'finish'], options);
        const canFinish = done.phase() === 'complete';
        assert.ok(canAbort || canFinish, `닫을 명령이 없음: ${label} (${state.phase})`);
        if (canFinish) assert.equal(done.activations(), 1, `닫은 뒤 편지 한 번: ${label}`);
        const row = allowed.get(state.phase) ?? new Set();
        if (canAbort) row.add('abort'); if (canFinish) row.add('finish');
        allowed.set(state.phase, row);
      }
      const here = capture(f);
      for (const op of Object.keys(OPS)) queue.push({trail: [...trail, op], from: here});
    }
  }
  t.diagnostic(`닿은 상태: ${JSON.stringify(Object.fromEntries(reached))}`);
  assert.deepEqual(Object.fromEntries([...allowed].map(([phase, set]) => [phase, [...set].sort()]).sort()), {
    accepted: ['abort', 'finish'], prepared: ['abort', 'finish'], preparing: ['abort'],
    'routes-pending': ['abort', 'finish'], stopped: ['finish'], transferred: ['finish'],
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
test('TODO-924 업무·관계표를 읽지 못해도 닫고, 모른다고 알린다', () => {
  const f = fixture().ready(); REACH.stopped(f); SUCCESSOR.gone(f);
  f.h.readWorks = () => { throw new Error('업무 이력 손상'); };
  fs.writeFileSync(f.hierarchy, '{');
  const s = f.h.abort(f.id);
  assert.deepEqual([s.phase, s.closedWithoutSuccessor.hierarchy, s.closedWithoutSuccessor.ownerlessWorks], ['aborted', null, null]);
  assert.match(s.warning, /관계표를 읽지 못함/); assert.match(s.warning, /업무 목록을 읽지 못함/);
});

// 전환이 확정된 뒤의 모든 (단계 × 후임 사정)에서 무엇이 닫는지. 편지 결과와 후임 사정을 어떤 순서로 섞어도 표는 같다.
test('TODO-924 상태 전이 탐색: 책임을 넘긴 뒤에도 닫는 명령이 없는 상태는 없고 편지는 많아야 한 번이다', t => {
  const steps = {finish: f => f.finish(), abort: f => f.h.abort(f.id),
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
    assert.ok(f.activations() <= 1, `편지 중복: ${label}`);
    if (['complete', 'aborted'].includes(phase)) {
      const again = run(here, 'letter-ok', 'finish', 'abort');
      assert.deepEqual([again.phase(), again.activations()], [phase, f.activations()], `닫힌 뒤 그대로: ${label}`);
      continue;
    }
    if (phase !== 'routes-pending') {
      const by = ['finish', 'abort'].filter(command => closes(here, command));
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
    // 갔는지 모르는 편지: 후임이 살아 있으면 어느 명령도 다시 보내거나 닫지 않는다. 후임 세션이 끝나야 abort로 닫힌다.
    ...['same', 'restart', 'stray'].map(x => [`activation-pending / ${x}`, 'gone+abort']), ['activation-pending / gone', 'abort'],
  ].sort(([a], [b]) => a < b ? -1 : 1)));
});
