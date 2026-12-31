import './helpers/isolated-home.mjs';
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {runWatch} from '../src/watch-runner.mjs';
import {restartRole} from '../src/restart.mjs';
import {acquireSendLock, recoveryLockPath, startDigest} from '../src/secretary-resume.mjs';
import {sleepOne, sleepDeps} from '../src/commands/sleep.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {settingsWith} from './helpers/runner-table.mjs';

// 계속 돌던 감시기가 `kadan restart`·`kadan claude refresh`의 끄고-켜는 틈에 걸릴 때의 작업자 `죽음`(KDN-TODO-1098).
// 틈의 모양은 지어내지 않는다: 실제 restartRole을 가짜 바닥으로 돌려 그 순간의 원장·세션·복원 잠금을 떠 와서 감시 주기(runWatch)에 넣는다.
// 바닥·시계·전달·맥 알림은 모두 가짜이고 홈은 시험용 임시 폴더다. 1주기 = 1분.
const W = 'qa-worker', BOSS = 'qa-감독', SESSION = `kadan-${W}`, ID = `death:${SESSION}`, KEY = 'qa/t1';
const T0 = Date.parse('2026-12-28T00:00:00Z'), MIN = 60_000, AT = 2;
const stamp = minute => new Date(T0 + minute * MIN).toISOString();
const parents = new Map([[W, BOSS], [BOSS, '@user']]);
const HOME = process.env.KADAN_HOME, CONVERSATION = '0197aaaa-1111-4222-8333-444455556666';
const LOCK = recoveryLockPath(HOME, SESSION);
const lock = on => { if (on) fs.mkdirSync(LOCK, {recursive: true}); else if (fs.existsSync(LOCK)) fs.rmdirSync(LOCK); };
afterEach(() => lock(false));

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gap-cwd-'));
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gap-user-'));
const base = () => [
  {kind: 'start', floor: 'tmux', role: W, session: SESSION, panePid: '1', cwd, roleProfile: 'worker', by: BOSS, t: stamp(0),
    cmd: 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions'},
  {kind: 'start', role: BOSS, session: `kadan-${BOSS}`, panePid: '2', harness: 'codex', t: stamp(0)},
  {kind: 'send', role: W, session: SESSION, taskId: 't1', executionKey: KEY, by: BOSS, t: stamp(0)}];

// 실제 재시작을 한 번 돌리며 세 틈과 끝의 상태를 떠 온다. fail: 새 세션을 만들지 못한다.
function restartMoments({flags = {}, fail = false} = {}) {
  const entries = base(), moments = {};
  let pid = '1';
  const shot = name => { moments[name] = {entries: [...entries], pid, locked: fs.existsSync(LOCK)}; };
  const sessions = path.join(homeDir, '.claude/sessions'), projects = path.join(homeDir, '.claude/projects/-x');
  for (const dir of [sessions, projects]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(sessions, '150.json'), JSON.stringify({sessionId: CONVERSATION, tmux: `${SESSION}:@3.%3`}));
  fs.writeFileSync(path.join(projects, `${CONVERSATION}.jsonl`), '{}');
  const floor = {name: 'tmux', alive: () => pid !== null, pid: () => pid,
    stop: () => { pid = null; shot('끈 직후, 멈춤 기록 전'); },
    create: () => {
      shot('멈춤 기록 뒤, 새 세션 전');
      if (fail) throw new Error('새 세션 실패(시험)');
      pid = '200';
      return {panePid: pid};
    }};
  const deps = {read: () => entries, record: e => entries.push({t: stamp(AT), ...e}), pendingCards: () => [], closeWindow: () => ({}),
    openWindow: () => { shot('새 세션 뒤, 시작 기록 전'); return {method: 'manual'}; }, beforeStop: () => {},
    paneInfo: () => ({panePid: '1', location: `${SESSION}:@3.%3`}),
    processTree: () => [{pid: '1', ppid: '0', args: '-zsh'}, {pid: '150', ppid: '1', args: entries[0].cmd}],
    openFiles: () => [], processStartedAt: () => 1000, readJson: file => JSON.parse(fs.readFileSync(file, 'utf8')), homeDir};
  const run = () => restartRole({home: HOME, role: W, session: SESSION, flags, floor, settings: settingsWith(), deps});
  if (fail) assert.throws(run, /새 세션을 만들지 못했다/); else run();
  shot('끝');
  return moments;
}
// 실제 잠재우기(kadan sleep --force)를 한 번 돌리며 끈 직후와 끝을 떠 온다. 원장·끄기 본체·잠금은 진짜, 바닥·대화 조회는 가짜다.
function sleepMoments() {
  for (const entry of base()) appendLedger(entry, HOME);
  const moments = {};
  let pid = '1';
  const shot = name => { moments[name] = {entries: readLedger(HOME), pid, locked: fs.existsSync(LOCK)}; };
  const floor = {name: 'tmux', alive: () => pid !== null, pid: () => pid, read: () => '❯', list: () => [],
    stop: () => { pid = null; shot('끈 직후, 기록 전'); }};
  const start = readLedger(HOME).find(entry => entry.kind === 'start' && entry.session === SESSION);
  const deps = {...sleepDeps(HOME, floor), settings: () => settingsWith(), stored: () => true, confirmIdle: () => {},
    modelChoices: () => new Map([['claude-haiku-5-5', ['low']]]), hierarchy: () => null, liveSessions: () => [SESSION],
    lookup: () => ({conversation: CONVERSATION, conversationStart: startDigest(start)}), handoverOpen: () => false,
    decisions: () => [], selfStop: {isSelf: () => false}, repoRoot: dir => dir, autopilotOn: () => false};
  const result = sleepOne({home: HOME, role: W, floor, force: true, deps, log() {}, warn() {}});
  assert.equal(result.result, 'slept', JSON.stringify(result));
  shot('끝');
  return moments;
}
const alive = {entries: base(), pid: '1', locked: false}, gone = {...alive, pid: null};

// states(분) → {entries, pid, locked, first?, created?, pidNow?}. first: 그 순회의 첫 원장 읽기에만 보이는 옛 원장. 돌려주는 값은 작업자에 관한 것만이다.
// created: 세션 목록에 적힌 생성 시각(초). pidNow: 목록을 읽은 뒤 그 세션을 다시 물었을 때의 PID(없으면 목록과 같다). step: 순회 간격(분).
async function watch(states, {cycles = 6, seeded = [], onRead = () => {}, step = 1} = {}) {
  let minute = 0, reads = 0, now;
  const rows = [], sent = [], popups = [], controller = new AbortController();
  const enter = () => { now = states(minute); reads = 0; lock(now.locked); };
  const card = {id: 't1', key: KEY, role: W, board: 'qa', status: 'assigned', workType: 'execution', activity: 'running',
    activityRole: W, activityAt: stamp(0), at: stamp(0), by: W};
  enter();
  await runWatch({signal: controller.signal, intervalMs: step * MIN, stallN: 100, stallAfterMs: 1e9, idleMs: 1e9, parents, routes: new Map(),
    superRole: null, now: () => T0 + minute * MIN, readCards: () => [card], readWorks: () => [], readDecisions: () => [],
    readEntries: () => {
      onRead(minute, ++reads);
      return [...(reads === 1 && now.first ? now.first : now.entries), ...seeded, ...rows];
    },
    floor: {name: 'fake', read: session => `${session} 화면 ${'abcdefghij'[minute % 10]}`,
      pid: session => (session === SESSION ? now.pidNow ?? now.pid : '2'),
      list: () => [...(now.pid ? [{session: SESSION, pid: now.pid, ...(now.created ? {created: now.created} : {})}] : []),
        {session: `kadan-${BOSS}`, pid: '2'}]},
    sendAlert: (role, message) => sent.push(`${minute}분 ${role} ${message.split('\n')[0]}`), sendNudge: () => {}, print: () => {},
    userNotify: true, record: e => rows.push({...e, t: stamp(minute), minute}),
    spawn: (bin, args = []) => { if (/osascript/.test(bin)) popups.push(args.join(' ')); return {status: 0, stdout: ''}; },
    sleep: async () => { await setImmediate(); if ((minute += step) >= cycles) controller.abort(); else enter(); }});
  const alerts = rows.filter(e => e.kind === 'alert' && e.session === SESSION)
    .map(e => `${e.minute}분 ${e.id === ID ? '죽음' : e.alertKind}${e.resolved ? ' 해소' : ''}`);
  return {alerts, sent, popups: popups.length};
}
const quiet = {alerts: [], sent: [], popups: 0};
const opensAt = (out, minute, name) => {
  assert.deepEqual(out.alerts, [`${minute}분 죽음`], name);
  assert.equal(out.sent.length, 1, name);
  assert.match(out.sent[0], new RegExp(`^${minute}분 ${BOSS} .*세션 종료 의심`, 'u'), name);
};

for (const [command, flags] of [['kadan restart', {}], ['kadan claude refresh', {accountRefresh: true}]]) {
  for (const gap of ['멈춤 기록 뒤, 새 세션 전', '끈 직후, 멈춤 기록 전', '새 세션 뒤, 시작 기록 전']) {
    test(`계속 돌던 감시기가 ${command} 틈에 걸려도 어떤 경보·우편·알림도 없다: ${gap}`, async () => {
      const moments = restartMoments({flags});
      const out = await watch(minute => (minute < AT ? alive : minute === AT ? moments[gap] : moments.끝));
      assert.deepEqual(out, quiet);
    });
  }
}

test('순회가 원장을 읽은 뒤에 재시작이 끝까지 끝나도 헛 죽음이 없다(원장은 옛것, 세션 목록은 새것)', async () => {
  const end = restartMoments().끝;
  assert.deepEqual(await watch(minute => (minute < AT ? alive : {...end, first: minute === AT ? alive.entries : null})), quiet);
});

test('재시작이 실패해 세션이 돌아오지 않으면 바로 다음 순회에 죽음이 열린다', async () => {
  const end = restartMoments({fail: true}).끝;
  assert.equal(end.locked, false);
  opensAt(await watch(minute => (minute < AT ? alive : end)), AT + 1);
});

test('재시작 도중 명령이 죽어 잠금만 남아도, 새 세션의 시작 기록이 끝내 없어도 다음 순회에 죽음이 열린다', async () => {
  const moments = restartMoments();
  for (const gap of ['끈 직후, 멈춤 기록 전', '새 세션 뒤, 시작 기록 전']) {
    assert.equal(moments[gap].locked, true, gap);
    opensAt(await watch(minute => (minute < AT ? alive : moments[gap])), AT + 1, gap);
  }
});

test('근거 없이 사라지면 그 순회에 바로 죽음이다: 재시작한 적 없음, 앞서 재시작을 끝낸 세대', async () => {
  opensAt(await watch(minute => (minute < AT ? alive : gone)), AT);
  const end = restartMoments().끝;
  opensAt(await watch(minute => (minute < AT ? end : {...end, pid: null})), AT);
  opensAt(await watch(minute => (minute < AT ? end : {...end, pid: '999'})), AT);
});

test('글을 보내는 쪽이 쥔 역할 잠금은 재시작의 근거가 아니다: 그 순회에 바로 죽음이다(KDN-TODO-015)', async () => {
  let release = null;
  try {
    opensAt(await watch(minute => (minute < AT ? alive : gone), {cycles: AT + 1, onRead: (minute, nth) => {
      if (minute === AT && nth === 1) release = acquireSendLock(HOME, SESSION, {waitMs: 0});
    }}), AT);
    assert.equal(fs.existsSync(LOCK), true);
  } finally { release?.(); }
});

test('사라진 세션의 원장을 다시 읽지 못하면 가리지 않고 바로 죽음을 연다', async () => {
  opensAt(await watch(minute => (minute < AT ? alive : gone), {onRead: (minute, nth) => {
    if (minute === AT && nth > 1) throw new Error('원장 읽기 실패(시험)');
  }}), AT);
});

test('일부러 끈 것(kadan stop·kadan sleep·교대한 선임 종료)은 그대로 죽음이 없다', async () => {
  for (const extra of [{}, {sleep: true, conversation: CONVERSATION}, {handoverId: 'h1'}]) {
    const entries = [...base(), {kind: 'stop', role: W, session: SESSION, by: BOSS, t: stamp(AT), ...extra}];
    assert.deepEqual(await watch(minute => (minute < AT ? alive : {entries, pid: null, locked: false})), quiet, JSON.stringify(extra));
  }
});

test('kadan sleep이 세션을 끈 직후 기록하기 전에 걸려도 죽음이 없다(재시작과 같은 잠금을 쥔다)', async () => {
  const moments = sleepMoments(), gap = moments['끈 직후, 기록 전'];
  assert.deepEqual([gap.locked, moments.끝.locked, moments.끝.entries.at(-1).sleep], [true, false, true]);
  assert.deepEqual(await watch(minute => (minute < AT ? alive : minute === AT ? gap : moments.끝)), quiet);
  // 기록하지 못하고 멈췄으면 다음 순회에 열린다.
  opensAt(await watch(minute => (minute < AT ? alive : gap)), AT + 1);
});

test('이미 열린 죽음은 재시작 근거가 생겨도 닫히거나 다시 울리지 않고, 새 시작이 기록된 뒤에 닫힌다', async () => {
  const moments = restartMoments(), gap = {...moments['멈춤 기록 뒤, 새 세션 전'], locked: true};
  const out = await watch(minute => (minute < AT ? alive : minute === AT ? gone : minute < 5 ? gap : moments.끝), {cycles: 8});
  assert.deepEqual([out.alerts, out.sent.length], [['2분 죽음', '5분 죽음 해소'], 1]);
  // 감시기를 다시 켜 원장에서 이어받은 죽음도 같다.
  const open = {kind: 'alert', id: ID, alertKind: '죽음', level: 'RED', role: W, session: SESSION, recipient: BOSS, delivered: true, by: 'watch', t: stamp(0)};
  assert.deepEqual(await watch(() => gap, {seeded: [open]}), quiet);
});

test('[남긴 사각] 첫 순회부터 재시작 틈이면 끝내 돌아오지 않아도 죽음을 열지 않는다(KDN-TODO-1097 그대로)', async () => {
  const moments = restartMoments();
  for (const gap of ['멈춤 기록 뒤, 새 세션 전', '끈 직후, 멈춤 기록 전', '새 세션 뒤, 시작 기록 전']) {
    assert.deepEqual(await watch(() => moments[gap]), quiet, gap);
  }
});

// ======== KDN-TODO-244: 재시작 근거가 없는 새 시작(`kadan stop` 뒤 `kadan start`) ========
// startedAt(분)에 새로 시작한 뒤의 상태. 순회는 옛 원장(first)을 읽었거나, 시작 기록이 아직 없는 원장을 읽었다.
const stopRow = minute => ({kind: 'stop', role: W, session: SESSION, by: BOSS, t: stamp(minute)});
const startRow = (minute, extra = {}) => ({...base()[0], panePid: '200', t: stamp(minute), ...extra});
const fresh = startedAt => {
  const stopped = [...base(), stopRow(startedAt - 0.1)], entries = [...stopped, startRow(startedAt)];
  return {
    end: {entries, pid: '200', locked: false},
    '원장은 옛것, 목록은 새 PID': {entries, first: alive.entries, pid: '200', locked: false},
    '목록에는 없고 그 직후 새로 떴음': {entries, first: alive.entries, pid: null, pidNow: '200', locked: false},
    '세션은 떴고 시작 기록은 아직': {entries: stopped, pid: '200', created: (T0 + startedAt * MIN) / 1000, locked: false},
  };
};
const FRESH = Object.keys(fresh(AT)).slice(1);

for (const gap of FRESH) test(`244: 새로 시작한 지 1분 안이고 살아 있으면 죽음이 아니다: ${gap}`, async () => {
  const at = fresh(AT - 0.2);
  assert.deepEqual(await watch(minute => (minute < AT ? alive : minute === AT ? at[gap] : at.end)), quiet);
});

test('244: 1분이 지나도 어긋나 있으면 죽음이다', async () => {
  const pending = '세션은 떴고 시작 기록은 아직';
  opensAt(await watch(minute => (minute < AT ? alive : fresh(AT - 0.2)[pending])), AT + 1, '기록이 끝내 없음');
  for (const gap of FRESH) opensAt(await watch(minute => (minute < AT ? alive : fresh(AT - 1.05)[gap])), AT, `1분 넘김: ${gap}`);
});

test('244: 순회 간격이 짧으면 1분 안의 여러 순회를 봐주고, 1분이 되는 순회에 죽음이다', async () => {
  const at = fresh(AT)['세션은 떴고 시작 기록은 아직'];
  opensAt(await watch(minute => (minute < AT ? alive : at), {step: 0.25}), AT + 1);
});

test('244: 1분 안이라도 프로세스가 없거나, 산 PID가 시작 기록과 다르면 바로 죽음이다', async () => {
  const at = fresh(AT - 0.2);
  opensAt(await watch(minute => (minute < AT ? alive : {...at.end, first: alive.entries, pid: null})), AT, '프로세스 없음');
  opensAt(await watch(minute => (minute < AT ? alive : {...at.end, first: alive.entries, pid: '999'})), AT, '다른 PID');
});

test('244: 이미 열린 죽음은 새 시작 근거로 닫히지 않고, 시작 기록과 맞은 뒤에 닫힌다', async () => {
  const at = fresh(3);
  const out = await watch(minute => (minute < AT ? alive : minute === AT ? gone
    : minute === 3 ? at['세션은 떴고 시작 기록은 아직'] : at.end));
  assert.deepEqual([out.alerts, out.sent.length], [['2분 죽음', '4분 죽음 해소'], 1]);
});

// 세션 목록의 생성 시각은 초 단위로 버린 값이라 그 세션의 시작 기록보다 늦지 않다.
const createdAt = minute => Math.floor((T0 + minute * MIN) / 1000);

test('244: 생성 시각이 1분 안이어도, 같은 세션의 PID가 시작 기록과 달라지면 바로 죽음이다', async () => {
  const same = pid => ({entries: base(), pid, created: createdAt(0), locked: false});
  opensAt(await watch(minute => same(minute < 0.25 ? '1' : '999'), {step: 0.25, cycles: 2}), 0.25);
});

test('244: 옛 원장을 읽은 순회에 새 시작 기록과 다른 PID가 보이면, 생성 시각이 1분 안이어도 바로 죽음이다', async () => {
  const at = fresh(AT - 0.2), swapped = {...at.end, first: alive.entries, pid: '999', created: createdAt(AT - 0.2)};
  opensAt(await watch(minute => (minute < AT ? alive : swapped)), AT);
});

test('244: 생성 시각은 초 단위로 버린 값이다: 같은 초에 적힌 시작 기록도 이 세션의 기록으로 본다', async () => {
  // 48.3초에 만든 세션(목록에는 48초)의 시작 기록이 48.7초에 적혔다.
  const second = (AT - 0.2) * 60, at = (second + 0.7) / 60, created = createdAt((second + 0.3) / 60);
  const end = {entries: [...base(), stopRow(at - 0.1), startRow(at)], pid: '200', created, locked: false};
  assert.ok(created * 1000 < Date.parse(stamp(at)) && Date.parse(stamp(at)) < (created + 1) * 1000);
  const late = {...end, first: alive.entries};
  assert.deepEqual(await watch(minute => (minute < AT ? alive : minute === AT ? late : end)), quiet, 'PID가 같음');
  opensAt(await watch(minute => (minute < AT ? alive : {...late, pid: '999'})), AT, 'PID가 다름');
});

test('244: 시작 기록이 아직인 틈은 앞 세대의 기록이 끄기든 시작이든 그대로 봐준다', async () => {
  // 스스로 죽은 역할을 다시 띄우면 끄기 기록이 없다: 마지막 기록이 앞 세대의 start다.
  const pending = {entries: base(), pid: '200', created: createdAt(AT - 0.2), locked: false};
  const end = {...pending, entries: [...base(), startRow(AT - 0.1)]};
  assert.deepEqual(await watch(minute => (minute < AT ? alive : minute === AT ? pending : end)), quiet);
});
