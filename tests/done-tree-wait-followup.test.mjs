// Why: 완료·트리·대기·후속 판정이 명령마다 어긋나던 네 가지(발견 목록 묶음 2의 2~5번)를 한 파일에서 고정한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildTree} from '../src/cli-tree.mjs';
import {openTaskIds} from '../src/handover-state.mjs';
import {hookTaskMatcher, runWaitLoop, waitBaseSend} from '../src/cli-wait-done.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {appendSpool} from '../src/stop-hook-spool.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {workFollowup} from '../src/work-followup.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const role = 'p-worker', session = `kadan-${role}`;
const row = (kind, n, extra = {}) => ({kind, role, session, taskId: 'c', t: at(n), ...extra});

// ── 3번: 재발령된 과거 기록은 트리에서도 미완료다 ─────────────────────────────
const treeCard = entries => buildTree([{kind: 'start', role, session, panePid: 11, t: at(0)}, ...entries],
  {[session]: {alive: true, pid: 11}})[0].roles[0].cards[0];

test('트리: 완료 뒤 다시 발령된 과거 기록은 옛 완료가 아니라 보냄으로 보인다', () => {
  const again = [row('send', 1), row('done', 2, {result: 'ok'}), row('send', 3)];
  assert.deepEqual(openTaskIds(again, role), ['c'], '다른 조회는 미완료로 본다');
  const card = treeCard(again);
  assert.equal(card.state, 'sent');
  assert.equal(card.at, at(3));
  assert.equal(card.result, undefined);
});

test('트리: 정상 완료와 발령 없는 완료는 그대로 완료다', () => {
  assert.deepEqual([treeCard([row('send', 1), row('done', 2, {result: 'ok'})])].map(c => [c.state, c.result, c.at]),
    [['done', 'ok', at(2)]]);
  assert.equal(treeCard([row('done', 2, {result: 'failed'})]).result, 'failed');
});

// ── 4번: kadan wait의 기준은 마지막 카드 발령이다 ───────────────────────────
// 화면의 마지막 줄이 실제로 보일 때까지 기다린다. 정해진 시간만 쉬면 맥이 바쁠 때 빈 화면으로 시험하게 된다.
function waitForScreen(socket, env, screen) {
  const last = screen.split('\\n').filter(Boolean).at(-1), deadline = Date.now() + 5000;
  let shown;
  do {
    shown = spawnSync('tmux', ['-u', '-L', socket, 'capture-pane', '-p', '-t', `=${session}:`], {env, encoding: 'utf8'});
    if (shown.status === 0 && shown.stdout.includes(last)) return;
    spawnSync('sleep', ['0.05']);
  } while (Date.now() < deadline);
  assert.fail(`화면이 5초 안에 준비되지 않음(조회 종료 ${shown.status}): ${shown.stdout}${shown.stderr}`);
}
// 화면에 screen을 찍고 멈춘 역할 하나를 격리 tmux에 띄우고, 원장 줄을 직접 넣은 뒤 실제 wait 명령을 돌린다.
// cards: 미리 등록할 카드의 정식 주소(저장소/ID). later: 화면이 뜨고 3초 뒤(대기 중)에 더 나오는 글.
function waitCase(screen, rows, {spool = [], timeout = '4', quiet = '1', cards = [], later = ''} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-wait-base-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const store = new CardStore(home);
  for (const key of cards) {
    const [repo, id] = key.split('/');
    store.create({repo, id, repoPath: os.tmpdir(), title: id, body: '# 시험', by: '사람'});
  }
  const socket = `wait-base-${process.pid}-${path.basename(home).slice(-6)}`;
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ROLE: ''};
  delete env.TMUX; delete env.TMUX_PANE;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000});
  const file = path.join(home, 'screen.sh');
  fs.writeFileSync(file, `#!/bin/sh\nprintf '${screen}'\nsleep 3\nprintf '${later}'\nexec sleep 60\n`, {mode: 0o755});
  try {
    const started = run('start', role, '--hidden', '--cmd', file);
    assert.equal(started.status, 0, started.stderr);
    waitForScreen(socket, env, screen);
    for (const entry of rows) appendLedger({role, session, by: 'p-감독', ...entry}, home);
    for (const entry of spool) appendSpool(home, {role, harness: 'claude', sessionId: 's', ...entry});
    const result = run('wait', role, '--timeout', timeout, '--quiet', quiet, '--interval', '1');
    return {...result, done: readLedger(home).filter(e => e.kind === 'done')};
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server'], {env});
  }
}
const tmux = {skip: spawnSync('tmux', ['-V']).status !== 0};
const marker = {taskId: 'c', result: 'ok'};

test('wait: 완료 표시 뒤에 온 일반 우편은 발령 때의 화면 기준선을 가리지 않는다', tmux, () => {
  const r = waitCase('일 끝\\nKADAN:DONE c ok\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /완료 마커: taskId=c 결과=ok/);
  assert.deepEqual(r.done.map(e => [e.taskId, e.result, e.via]), [['c', 'ok', 'screen']]);
});

test('wait: 완료 표시 뒤에 온 일반 우편은 Stop 훅 증거를 가리지 않는다', tmux, () => {
  const r = waitCase('화면에는 표시가 없다\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'send', baselineMarkers: [], t: at(3)},
  ], {spool: [{...marker, at: at(2)}]});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.done.map(e => [e.taskId, e.result, e.via]), [['c', 'ok', 'hook']]);
});

test('wait: 발령 기준선이 없으면 화면에 이미 있던 표시를 시작 전 마커로 알린다', tmux, () => {
  const none = waitCase('일 끝\\nKADAN:DONE c ok\\n', []);
  assert.equal(none.status, 2, none.stdout + none.stderr);
  assert.match(none.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
  assert.match(none.stdout, /초간 출력 없음, 새 마커 없음 — 사람 확인 필요/, '이미 있던 마커와 어긋나게 말하지 않는다');
  assert.match(waitCase('아직 하는 중\\n', []).stdout, /초간 출력 없음, 마커 없음 — 사람 확인 필요/, '마커가 아예 없으면 전과 같다');
  assert.equal(none.done.length, 0, '알리기만 하고 완료로 기록하지 않는다');
  const mail = waitCase('일 끝\\nKADAN:DONE c ok\\n', [{kind: 'send', baselineMarkers: [marker], t: at(3)}]);
  assert.equal(mail.status, 2);
  assert.match(mail.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
});

test('wait: 이미 완료 확정한 발령 뒤의 카드 없는 일은 옛 완료로 바로 끝나지 않는다', tmux, () => {
  const r = waitCase('앞 일\\nKADAN:DONE c ok\\n새 일을 하는 중\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'done', ...marker, t: at(2)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.done.length, 1, '완료를 한 번 더 기록하지 않는다');
});

test('wait: 확정된 발령 뒤 카드 없는 일의 표시가 대기 시작 전에 나와도 지금처럼 완료로 읽는다', tmux, () => {
  const r = waitCase('KADAN:DONE c ok\\n새 일 끝\\nKADAN:DONE solo ok\\n', [
    {kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)},
    {kind: 'done', ...marker, t: at(2)},
    {kind: 'send', baselineMarkers: [marker], t: at(3)},
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.done.map(e => e.taskId), ['c', 'solo']);
});

// 같은 역할 이름을 새 대화가 다시 쓴 원장: 첫 세대는 c를 발령받고 끝내지 않은 채 꺼졌다.
const start = (n, panePid, extra = {}) => ({kind: 'start', role, session, panePid, t: at(n), ...extra});
const mail = (n, extra = {}) => ({kind: 'send', role, session, t: at(n), ...extra});
const base = entries => waitBaseSend({entries, session, role});

test('wait 기준: 새 대화로 다시 쓴 이름은 이전 세대의 미완료 발령을 잇지 않고, 이어 연 대화는 잇는다', () => {
  const old = [start(0, 11), row('send', 1), {kind: 'stop', role, session, t: at(2)}];
  const fresh = mail(4);
  assert.equal(base([...old, start(3, 22), fresh]), fresh);
  assert.equal(base([...old, start(3, 22)]), null, '새 세대에 보낸 것이 없으면 기준도 없다');
  const again = row('send', 4);
  assert.equal(base([...old, start(3, 22), again, mail(5)]), again, '새 세대에 다시 발령했으면 그 발령이다');
  assert.equal(base([...old, start(3, 22, {restartOf: 'x'}), fresh]), old[1]);
});

test('wait: 이전 세대가 남긴 훅 증거로 새 세대의 대기를 끝내지 않는다', tmux, () => {
  const generations = [row('send', 1, {baselineMarkers: []}), {kind: 'stop', t: at(3)}, {kind: 'start', panePid: '99999', t: at(4)}];
  for (const rows of [generations, [...generations, mail(5, {baselineMarkers: []})]]) {
    const r = waitCase('새 일을 하는 중\\n', rows, {spool: [{...marker, at: at(2)}]});
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.done.length, 0);
  }
});

test('wait 기준: 나중 발령이 먼저 완료돼도 앞선 미완료 발령을 고른다', () => {
  const a = row('send', 1, {taskId: 'a'}), rows = [a, row('send', 2, {taskId: 'b'}), row('done', 3, {taskId: 'b', result: 'ok'})];
  assert.equal(base(rows), a);
  assert.equal(base([...rows, mail(4)]), a);
});

test('wait 기준: 완료 확정한 발령이 마지막이면 기준이 없고, 옛 마커나 훅으로 완료를 또 적지 않는다', tmux, () => {
  assert.equal(base([row('send', 1), row('done', 2, {result: 'ok'})]), null);
  const rows = [row('send', 1, {baselineMarkers: []}), row('done', 3, {result: 'ok'})];
  const r = waitCase('일 끝\\nKADAN:DONE c ok\\n', rows, {spool: [{...marker, at: at(2)}]});
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
  assert.equal(r.done.length, 1);
  const recorded = [], floor = {name: 'tmux', waitForChange() {}, read: () => ({text: 'KADAN:DONE c ok\n'})};
  const loop = runWaitLoop({floor, session, role, intervalMs: 1, timeoutMs: 1000, quietMs: 0, noteExisting: true, cards: [],
    baselineMarkers: base(rows)?.baselineMarkers, record: e => recorded.push(e)});
  assert.deepEqual([loop.code, loop.existing, recorded], [2, [marker], []]);
});

test('wait: 다른 카드의 화면 표시만으로는 끝나지 않고, 카드 없는 일은 지금처럼 표시를 그대로 읽는다', () => {
  const loop = (rows, ...shown) => {
    const from = base(rows), recorded = [];
    const floor = {name: 'fake', waitForChange() {}, read: () => ({text: shown.map(id => `KADAN:DONE ${id} ok\n`).join('')})};
    const hook = from.taskId ? {home: process.env.KADAN_HOME, since: from.t, taskMatches: hookTaskMatcher({dispatch: from})} : null;
    const {code} = runWaitLoop({floor, session, role, intervalMs: 1, timeoutMs: 1000, quietMs: 0, cards: [],
      baselineMarkers: from.baselineMarkers, hook, record: e => recorded.push(e.taskId)});
    return [code, recorded];
  };
  const sent = (n, taskId) => row('send', n, {taskId, baselineMarkers: []});
  const rows = [sent(1, 'a'), sent(2, 'b'), row('done', 3, {taskId: 'b', result: 'ok'})];
  assert.deepEqual(loop(rows, 'b'), [2, []], '이미 확정한 b를 또 적지 않는다');
  assert.deepEqual(loop(rows, 'a'), [0, ['a']]);
  assert.deepEqual(loop(rows, 'a', 'b'), [0, ['a']]);
  assert.deepEqual(loop([sent(1, 'c'), row('done', 2, {result: 'ok'}), mail(3, {baselineMarkers: [marker]})], 'c', 'solo'), [0, ['solo']]);
});

// 기준선 있음/없음 × 다른 카드 표시가 대기 전부터/대기 중에. 어느 쪽이든 그 카드는 others 한 번만 나온다.
test('wait: 조용히 멈췄을 때 화면에 남은 다른 카드의 표시를 카드마다 하나씩 others로 돌려준다', () => {
  const quiet = (baselineMarkers, first, then = first, incremental = false) => {
    const from = row('send', 1, {baselineMarkers}), recorded = [];
    let reads = 0;
    const floor = {name: 'fake', waitForChange() {}, read: () => ({text: reads++ ? then : first, incremental: incremental && reads > 1})};
    const r = runWaitLoop({floor, session, role, intervalMs: 1, timeoutMs: 1000, quietMs: 0, cards: [], baselineMarkers,
      noteExisting: !baselineMarkers, record: e => recorded.push(e),
      hook: {home: process.env.KADAN_HOME, since: from.t, taskMatches: hookTaskMatcher({dispatch: from})}});
    assert.deepEqual([r.code, r.reason, recorded], [2, 'quiet', []]);
    return [r.existing, r.others];
  };
  const b = {taskId: 'b', result: 'ok'}, shown = 'KADAN:DONE b ok\n';
  assert.deepEqual(quiet([], shown), [undefined, [b]], '기준선 있음, 대기 전부터');
  assert.deepEqual(quiet([b], shown), [undefined, [b]], '발령 때 이미 있던 표시도 화면에 보이면 알린다');
  assert.deepEqual(quiet([], '', shown), [undefined, [b]], '기준선 있음, 대기 중에');
  assert.deepEqual(quiet(undefined, shown), [[b], [b]], '기준선 없음, 대기 전부터');
  assert.deepEqual(quiet(undefined, '', shown), [undefined, [b]], '기준선 없음, 대기 중에');
  assert.deepEqual(quiet(undefined, shown, '새 글\n', true), [[b], [b]], '이어 읽는 바닥에서도 처음 화면의 표시를 잃지 않는다');
  assert.deepEqual(quiet(undefined, 'KADAN:DONE b failed\n', 'KADAN:DONE b failed\n' + shown),
    [[{taskId: 'b', result: 'failed'}], [b]], '결과가 바뀌면 마지막 것 하나');
  assert.deepEqual(quiet([], '하는 중\n'), [undefined, undefined]);
  assert.deepEqual(quiet(undefined, 'KADAN:DONE c ok\n'), [[marker], undefined], '대기 대상 자신의 표시는 다른 카드가 아니다');
});

test('wait: 다른 카드의 표시만 있으면 정지 보고 문구는 그대로 두고 구분 한 줄을 더한다', tmux, () => {
  const other = /^다른 카드 마커: taskId=b 결과=ok — 대기 대상이 아님, 완료로 기록하지 않음$/gm;
  for (const [name, baselineMarkers, said] of [['기준선 있음', [], '마커 없음'], ['기준선 없음', undefined, '새 마커 없음']]) {
    const r = waitCase('앞 일\\nKADAN:DONE b ok\\n새 일을 하는 중\\n', [{kind: 'send', taskId: 'c', baselineMarkers, t: at(1)}]);
    assert.equal(r.status, 2, name + r.stdout + r.stderr);
    assert.ok(r.stdout.includes(`초간 출력 없음, ${said} — 사람 확인 필요`), `${name}: ${r.stdout}`);
    assert.equal(r.stdout.match(other)?.length, 1, `${name}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /시작 전부터 있던 마커/, '같은 표시를 두 줄로 말하지 않는다');
    assert.equal(r.done.length, 0, name);
  }
  const own = waitCase('KADAN:DONE c ok\\n', [{kind: 'send', taskId: 'c', t: at(1)}]);
  assert.match(own.stdout, /시작 전부터 있던 마커: taskId=c 결과=ok/);
  assert.doesNotMatch(own.stdout, /다른 카드 마커/);
});

// 조용함 기준을 제한 시간보다 길게 줘, 멈춘 화면으로도 늘 제한 시간 도달(종료 3)로 끝나게 한다.
const TIMED_OUT = {timeout: '2', quiet: '60'};
test('wait: 제한 시간에 닿았을 때도 화면에 남은 다른 카드의 표시를 같은 줄로 알리고 종료 코드는 3이다', tmux, () => {
  const other = /^다른 카드 마커: taskId=b 결과=ok — 대기 대상이 아님, 완료로 기록하지 않음$/gm;
  for (const [name, baselineMarkers] of [['기준선 있음', []], ['기준선 없음', undefined]]) {
    const r = waitCase('앞 일\\nKADAN:DONE b ok\\n새 일을 하는 중\\n',
      [{kind: 'send', taskId: 'c', baselineMarkers, t: at(1)}], TIMED_OUT);
    assert.equal(r.status, 3, name + r.stdout + r.stderr);
    assert.match(r.stdout, /^제한 시간 도달: 아직 진행 중일 수 있음$/m, name);
    assert.equal(r.stdout.match(other)?.length, 1, `${name}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /시작 전부터 있던 마커/, '같은 표시를 두 줄로 말하지 않는다');
    assert.equal(r.done.length, 0, name);
  }
  const none = waitCase('하는 중\\n', [{kind: 'send', taskId: 'c', baselineMarkers: [], t: at(1)}], TIMED_OUT);
  assert.deepEqual([none.status, none.stdout], [3, '제한 시간 도달: 아직 진행 중일 수 있음\n'], '표시가 없으면 전과 같다');
});

test('wait: 다른 카드의 표시가 많으면 최근 3개만 적고 나머지는 수로 줄인다', tmux, () => {
  const line = id => `다른 카드 마커: taskId=${id} 결과=ok — 대기 대상이 아님, 완료로 기록하지 않음`;
  // b1이 맨 뒤에 다시 나왔으므로 최근 것이다. 화면 순서의 뒤쪽이 최근이다.
  const screen = ids => ids.map(id => `KADAN:DONE ${id} ok\\n`).join('') + '새 일을 하는 중\\n';
  const said = (ids, options, baselineMarkers) => {
    const r = waitCase(screen(ids), [{kind: 'send', taskId: 'c', baselineMarkers, t: at(1)}], options);
    assert.equal(r.done.length, 0);
    return [r.status, r.stdout.trim().split('\n').slice(1)];
  };
  const many = ['b1', 'b2', 'b3', 'b4', 'b5', 'b1'], short = [line('b4'), line('b5'), line('b1'), '다른 카드 마커: 외 2개'];
  assert.deepEqual(said(many, {}, []), [2, short], '조용한 정지');
  assert.deepEqual(said(many, TIMED_OUT, []), [3, short], '제한 시간 도달');
  assert.deepEqual(said(many, TIMED_OUT, undefined), [3, short], '기준선이 없어도 줄인 카드가 시작 전 마커로 새지 않는다');
  assert.deepEqual(said(['b1', 'b2', 'b3'], TIMED_OUT, []), [3, ['b1', 'b2', 'b3'].map(line)], '3개까지는 그대로다');
});

// 독립검수 421d22d1-1: 유일한 짧은 ID와 정식 주소를 두 장으로 세어 옛 결과까지 보이고 다른 카드 하나를 밀어냈다.
const otherLine = ([id, result]) => `다른 카드 마커: taskId=${id} 결과=${result} — 대기 대상이 아님, 완료로 기록하지 않음`;
const shownOthers = (marks, baselineMarkers, options) => {
  const screen = marks.map(([id, result]) => `KADAN:DONE ${id} ${result}\\n`).join('') + '일하는 중\\n';
  const r = waitCase(screen, [{kind: 'send', taskId: 'focus', baselineMarkers, t: at(1)}], options);
  assert.equal(r.done.length, 0, '알리기만 하고 완료로 기록하지 않는다');
  return [r.status, r.stdout.trim().split('\n').slice(1)];
};
test('wait: 유일한 짧은 ID와 정식 주소는 같은 카드 하나로 세고 마지막 표기와 결과만 적는다', tmux, () => {
  const cards = ['demo/a', 'demo/b', 'demo/c', 'demo/focus'], a = ['a', 'ok'], b = ['b', 'ok'];
  for (const [first, last] of [[['c', 'failed'], ['demo/c', 'ok']], [['demo/c', 'failed'], ['c', 'ok']]]) {
    for (const baselineMarkers of [[], undefined]) {
      for (const [status, options] of [[2, {}], [3, TIMED_OUT]]) {
        assert.deepEqual(shownOthers([a, b, first, last], baselineMarkers, {...options, cards}),
          [status, [a, b, last].map(otherLine)], JSON.stringify({first, baselineMarkers, status}));
      }
    }
  }
  // 줄인 카드가 두 주소로 남아 있어도 한 장으로 세고, 시작 전 마커로 다시 적지 않는다.
  const many = [['c', 'failed'], ['demo/c', 'ok'], a, b, ['x', 'ok']];
  assert.deepEqual(shownOthers(many, undefined, {...TIMED_OUT, cards}),
    [3, [...[a, b, ['x', 'ok']].map(otherLine), '다른 카드 마커: 외 1개']]);
});

test('wait: 시작 전 마커와 같은 카드가 대기 중에 다른 표기로 새로 끝나면 새 결과 한 줄만 적는다', tmux, () => {
  const options = {timeout: '5', quiet: '60', cards: ['demo/c', 'demo/focus'], later: 'KADAN:DONE demo/c ok\\n'};
  assert.deepEqual(shownOthers([['c', 'failed']], undefined, options), [3, [otherLine(['demo/c', 'ok'])]]);
});

test('wait: 기다리는 카드의 시작 전 마커도 두 표기를 한 장으로 세고 마지막 하나만 적는다', tmux, () => {
  const r = waitCase('KADAN:DONE focus failed\\nKADAN:DONE demo/focus ok\\n일하는 중\\n',
    [{kind: 'send', taskId: 'focus', t: at(1)}], {...TIMED_OUT, cards: ['demo/focus']});
  assert.deepEqual([r.status, r.stdout.trim().split('\n').slice(1), r.done.length],
    [3, ['시작 전부터 있던 마커: taskId=demo/focus 결과=ok — 이번 대기에서 새로 나온 것이 아님, 완료로 기록하지 않음'], 0]);
});

test('wait: 다른 저장소의 같은 이름 카드와 어느 카드인지 모르는 짧은 ID는 합치지 않는다', tmux, () => {
  const marks = [['demo/c', 'failed'], ['other/c', 'ok'], ['c', 'ok']];
  assert.deepEqual(shownOthers(marks, undefined, {...TIMED_OUT, cards: ['demo/c', 'other/c', 'demo/focus']}),
    [3, marks.map(otherLine)], '짧은 ID가 두 저장소에 있으면 모호하다');
  const unknown = [['none/c', 'failed'], ['c', 'ok']];
  assert.deepEqual(shownOthers(unknown, undefined, {...TIMED_OUT, cards: ['demo/c', 'demo/focus']}),
    [3, unknown.map(otherLine)], '등록되지 않은 주소는 원문 그대로 구분한다');
});

test('wait 기준: 연결이 끊긴 정식 주소의 발령은 같은 짧은 ID의 정상 발령을 가리지 않는다', () => {
  const cards = [{key: 'r/c', id: 'c'}], pick = entries => waitBaseSend({entries, session, role, cards});
  const valid = row('send', 1, {executionKey: 'r/c'}), broken = row('send', 2, {executionKey: 'missing/c'});
  assert.equal(pick([valid, broken]), valid);
  assert.equal(hookTaskMatcher({cards, dispatch: pick([valid, broken])})('c'), true);
  assert.equal(pick([broken]), null);
  const free = row('send', 3, {taskId: 'free'});
  assert.equal(pick([valid, free]), free, '중앙 카드가 없는 짧은 ID는 지금처럼 기준이 된다');
});

test('미완료 목록: 무관한 줄과 확정 전 인계를 걸러도 답이 같다', () => {
  const noise = [{kind: 'watch-cycle', t: at(1)}, mail(1), {kind: 'handover', phase: 'prepared', from: role, to: 'next', taskIds: ['c']}];
  const rows = [row('send', 1), ...noise, row('send', 2, {taskId: 'd'}), row('done', 3, {taskId: 'd', result: 'ok'})];
  assert.deepEqual([openTaskIds(rows, role), openTaskIds(rows, 'next')], [['c'], []]);
  const moved = [...rows, {kind: 'handover', phase: 'transferred', from: role, to: 'next', taskIds: ['c'], t: at(4)}];
  assert.deepEqual([openTaskIds(moved, role), openTaskIds(moved, 'next')], [[], ['c']]);
});

// ── 5번: 끝난 실행의 열린 결정도 업무의 현재 상태다 ─────────────────────────────
const work = {key: 'r/w', status: 'open', owner: '감독', at: at(0), history: [], executions: []};
const run = (id, extra = {}) => ({key: `r/${id}`, id, role: id, phase: 'implementation', round: 1, status: 'assigned', sentAt: at(1), ...extra});
const ask = {id: 'd', card: 'r/done', status: 'open', question: '범위를 넓힐까요?', at: at(5)};

for (const [name, finished] of [
  ['ok', {reportState: 'ok', completedAt: at(2)}],
  ['failed', {reportState: 'failed', completedAt: at(2)}],
  ['닫힌 카드', {status: 'cancelled'}],
]) {
  test(`후속: 끝난 실행(${name})의 열린 결정은 진행 중 실행이나 더 높은 라운드에 가려지지 않는다`, () => {
    const done = run('done', finished);
    const beside = workFollowup(work, [done, run('live', {running: true, activityAt: at(3)})], {decisions: [ask]});
    assert.equal(beside.executions.find(s => s.key === 'r/done').state, 'decision');
    assert.deepEqual([beside.state, beside.label, beside.owner], ['decision', '사용자 결정 대기', '@user']);
    const later = run('later', {round: 2, phase: 'review', reportState: 'ok', quality: 'pass', completedAt: at(4)});
    const above = workFollowup(work, [done, later], {decisions: [ask]});
    assert.deepEqual([above.state, above.label, above.owner], ['decision', '사용자 결정 대기', '@user']);
  });
}

test('후속: 진행 중 실행끼리의 병렬 표시와 답이 끝난 결정은 그대로다', () => {
  const live = [run('done', {running: true}), run('live', {running: true})];
  assert.equal(workFollowup(work, live, {decisions: [ask]}).state, 'parallel');
  const answered = {...ask, status: 'answered', answer: {at: at(1)}};
  const finished = [run('done', {reportState: 'ok', completedAt: at(2)}), run('live', {running: true, activityAt: at(3)})];
  assert.equal(workFollowup(work, finished, {decisions: [answered]}).state, 'running');
});
