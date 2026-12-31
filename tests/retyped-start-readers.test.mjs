// Why: 살아 있는 역할에 kadan start를 다시 치면(창을 다시 여는 정식 사용법) 명령·실행기·모델이 없고 폴더·시각이 다른 start가
// 끝에 붙는다. 그 기록을 그대로 읽던 곳들이 모두 "지금 세대를 띄운 기록"을 읽는지, 세대가 바뀌면 옛 값을 빌리지 않는지 본다.
// 세대 규칙 자체(모형·표)는 launch-start-generation.test.mjs, 자동 전달(F38)은 automatic-review.test.mjs가 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {collectRoles} from '../src/watch-roles.mjs';
import {assessRoles} from '../src/watch.mjs';
import {buildPreview, runRefresh} from '../src/claude-refresh.mjs';
import {watchResponsibility} from '../src/watch-report.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {buildTree} from '../src/cli-tree.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {withDashState} from '../src/dashboard-state-store.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {buildLaunchIndex, modelAt} from '../src/card-worktime.mjs';
import {describeStartCmd} from '../src/cli-start-support.mjs';
import {startDisplay} from '../src/cli-family.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';

const ROLE = 'r-작업자', SESSION = `kadan-${ROLE}`;
const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
// L: 새로 띄운 start, R: 다시 친 start(명령·실행기·모델 없음, 다른 폴더), S: stop. n은 시각(분)이다.
const L = (n, model, extra = {}) => ({t: at(n), kind: 'start', floor: 'tmux', role: ROLE, session: SESSION, panePid: '1',
  roleProfile: 'worker', cwd: '/launched', harness: 'claude', ...(model ? {model} : {}),
  cmd: `claude${model ? ` --model ${model}` : ''}`, ...extra});
const R = (n, extra = {}) => ({t: at(n), kind: 'start', floor: 'tmux', role: ROLE, session: SESSION, panePid: '1',
  roleProfile: 'worker', cwd: '/retyped', ...extra});
const S = n => ({t: at(n), kind: 'stop', role: ROLE, session: SESSION});

// 세대 경계 표: 기록 순서 → 지금 보여 줄 기록의 자리(명령 없는 새 세대는 마지막 기록 그대로이고 실행기·모델은 모름).
const TABLE = [
  ['시작만', [L(1, 'opus')], 0],
  ['다시 침', [L(1, 'opus'), R(2)], 0],
  ['다시 침 여러 번', [L(1, 'opus'), R(2), R(3), R(4)], 0],
  ['stop 뒤 새 start(PID 우연 일치)를 다시 침', [L(1, 'opus'), R(2), S(3), L(4, 'sonnet'), R(5)], 3],
  ['stop 없는 소멸 뒤 새 start(PID 다름)를 다시 침',
    [L(1, 'opus'), L(4, 'sonnet', {panePid: '2'}), R(5, {panePid: '2'})], 1],
  ['stop 없는 소멸 뒤 새 start(PID 우연 일치)', [L(1, 'opus'), R(2), L(4, 'sonnet')], 2],
  ['stop 뒤 명령 없는 start(PID 우연 일치)', [L(1, 'opus'), S(3), R(4)], 2],
  ['stop 없는 소멸 뒤 명령 없는 start(PID 다름)', [L(1, 'opus'), R(4, {panePid: '2'})], 1],
  ['다른 바닥의 같은 PID', [L(1, 'opus'), R(4, {floor: 'herdr'})], 1],
  ['모델 없는 명령으로 재시작한 뒤 다시 침', [L(1, 'opus'), S(3), L(4, null), R(5)], 2],
];
const pidOf = entries => String(entries.findLast(e => e.kind === 'start').panePid);
const floorOf = (entries, screen = '') => ({name: 'tmux', alive: () => true, pid: () => pidOf(entries), read: () => screen,
  list: () => [{session: SESSION, alive: true, pid: pidOf(entries)}]});

function dbHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-retyped-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  return home;
}

test('F18 감시 관측: 실행기는 지금 세대를 띄운 기록에서 읽는다', () => {
  for (const [name, entries, want] of TABLE) {
    const {observations} = collectRoles(floorOf(entries), entries);
    assert.equal(observations.get(SESSION).harness, entries[want].harness ?? null, name);
    assert.equal(observations.get(SESSION).startedAt, entries[want].t, name);
  }
  // 띄운 기록에 실행기 칸이 없으면 명령의 등록 실행기만 쓴다. 그것도 모르면 모름이다(추측 금지).
  for (const [cmd, want] of [['codex -m gpt-6-sol', 'codex'], ['zsh', null], ['codex; rm x', null]]) {
    const entries = [L(1, null, {harness: undefined, cmd}), R(2)];
    assert.equal(collectRoles(floorOf(entries), entries).observations.get(SESSION).harness, want, cmd);
  }
});

test('F18 감시 경보: 다시 친 codex 역할도 보안필터 경보가 난다', () => {
  const screen = JSON.parse(fs.readFileSync(new URL('./fixtures/security-filter-screens.json', import.meta.url),
    'utf8'))['A-test-output-then-notice'];
  const alertsOf = observations => assessRoles(new Map(), observations, 30_000, 30_000, 3).alerts.map(alert => alert.kind);
  const launch = L(1, 'gpt-6-sol', {harness: 'codex', cmd: 'codex -m gpt-6-sol'});
  for (const [name, entries] of [['시작만', [launch]], ['다시 침', [launch, R(2)]]]) {
    const {observations} = collectRoles(floorOf(entries, screen), entries);
    assert.deepEqual(alertsOf(observations), ['보안필터'], name);
  }
});

test('F05 claude refresh: 다시 친 역할도 한도 대상이고, 다른 세대의 명령은 빌리지 않는다', () => {
  const screens = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-limit-screens.json', import.meta.url), 'utf8'));
  for (const [name, entries, want] of TABLE) {
    const [row] = buildPreview({entries, floor: floorOf(entries, screens['pos-plain']), pendingCards: () => [], self: 'me'});
    const launched = entries[want].cmd != null;
    assert.deepEqual([row.harness, row.model, row.verdict, row.reason], launched
      ? ['claude', entries[want].model ?? null, 'target', '한도로 보임(규칙)']
      : [null, null, 'excluded', '실행기 모름'], name);
  }
  const stopped = [L(1, 'opus'), R(2), S(3)];
  const [row] = buildPreview({entries: stopped, floor: floorOf(stopped), pendingCards: () => [], self: 'me'});
  assert.deepEqual([row.verdict, row.reason], ['excluded', '기반'], '꺼진 세대는 대상이 아니다');
  // 옛 재사용 기록에 프로필 칸이 없어도 비서는 비서다.
  const secretary = [L(1, 'opus', {roleProfile: 'secretary'}), R(2, {roleProfile: undefined})];
  assert.equal(buildPreview({entries: secretary, floor: floorOf(secretary), pendingCards: () => [], self: 'me'})[0].reason, '비서');
});

test('F05 claude refresh: 다시 친 역할도 사람이 고르면 다시 켠다', () => {
  const screens = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-limit-screens.json', import.meta.url), 'utf8'));
  const idle = Object.entries(screens).find(([name]) => name.startsWith('neg-') && name !== 'neg-working')[1];
  const entries = [L(1, 'opus'), R(2)], restarted = [];
  const [result] = runRefresh({roles: [ROLE], entriesOf: () => entries, floor: floorOf(entries, idle), pendingCards: () => [],
    restart: ({role}) => { restarted.push(role);return {panePid: '9'}; }, self: 'me', sleep: () => {}, now: () => 0});
  assert.deepEqual([result.outcome, restarted], ['restarted', [ROLE]]);
});

test('F21 책임 지문: 다시 쳐도 그대로이고 세대가 바뀌면 바뀐다(배열·접힌 상태 두 길)', () => {
  const cards = [{key: 'x/task', id: 'task', role: ROLE, status: 'assigned', activity: 'running', at: at(0)}];
  const parents = new Map([[ROLE, 'r-감독'], ['r-감독', '@user']]);
  // 세대가 바뀌면 앞 발령은 감시 범위에서 빠지므로, 같은 발령을 늘 마지막에 붙여 시작 기록의 차이만 본다.
  const send = {t: at(9), kind: 'send', role: ROLE, session: SESSION, by: 'r-감독', taskId: 'task', executionKey: 'x/task'};
  const print = events => {
    const home = dbHome();
    for (const entry of [...events, send]) appendLedger(entry, home);
    const reader = createWatchMailReader(home, null, {readCards: () => cards, readWorks: () => []});
    const folded = watchResponsibility(ROLE, cards, reader.project(reader.readEntries(), cards), parents);
    assert.equal(folded, watchResponsibility(ROLE, cards, readLedger(home), parents), '두 길의 지문이 같다');
    assert.ok(folded);
    return folded;
  };
  const base = print([L(1, 'opus')]);
  assert.equal(print([L(1, 'opus'), R(2)]), base, '다시 침');
  assert.equal(print([L(1, 'opus'), R(2), R(3)]), base, '두 번 다시 침');
  const changed = {
    'stop 뒤 새 start(PID 우연 일치)': [L(1, 'opus'), S(3), L(4, 'opus')],
    'stop 뒤 명령 없는 start(PID 우연 일치)': [L(1, 'opus'), S(3), R(4)],
    'PID가 바뀐 새 start': [L(1, 'opus'), L(4, 'opus', {panePid: '2'})],
    'PID가 바뀐 명령 없는 start': [L(1, 'opus'), R(4, {panePid: '2'})],
  };
  for (const [name, events] of Object.entries(changed)) assert.notEqual(print(events), base, name);
});

test('F36 역할 트리: 실행기·모델·프로필은 띄운 기록, PID 대조는 마지막 기록이다', () => {
  for (const [name, entries, want] of TABLE) {
    const role = buildTree(entries, {[SESSION]: {alive: true, pid: pidOf(entries)}}).flatMap(b => b.roles)[0];
    assert.deepEqual([role.harness, role.model, role.life.pidState],
      [entries[want].harness ?? '모름', entries[want].model ?? '모름', 'match'], name);
  }
  // 재사용 표시(reuseOf)가 없는 옛 기록이어도 띄운 방식과 프로필은 띄운 기록의 것이다.
  const old = [L(1, 'opus', {launchSource: 'settings'}), R(2, {roleProfile: undefined})];
  const role = buildTree(old, {[SESSION]: {alive: true, pid: '1'}}).flatMap(b => b.roles)[0];
  assert.deepEqual([role.launch, role.roleProfile], [{source: 'settings'}, 'worker']);
});

test('F36 kadan status: 다시 친 역할의 실행기·모델이 모름으로 바뀌지 않는다', async () => {
  const {floor} = await import('../src/floor.mjs');
  const {cmdStatus} = await import('../src/commands/status.mjs');
  const home = dbHome(), saved = {home: process.env.KADAN_HOME, list: floor.list, log: console.log};
  const sessions = [];
  const wanted = TABLE.map(([, entries, want], i) => {
    const session = `kadan-r${i}`;
    for (const entry of entries) appendLedger({...entry, role: `r${i}`, session}, home);
    sessions.push({session, pid: pidOf(entries), attached: '0', created: 1_700_000_000});
    return `PID일치  ${entries[want].harness ?? '모름'} · ${entries[want].model ?? '모름'}`;
  });
  // 세션마다 원장 행을 다시 훑지 않는지: 그 행들을 거르는 횟수가 세션 수를 따라가면 안 된다.
  const lines = [], total = TABLE.flatMap(([, entries]) => entries).length, filter = Array.prototype.filter;
  let scans = 0;
  try {
    process.env.KADAN_HOME = home;
    floor.list = () => sessions;
    console.log = line => lines.push(line);
    Array.prototype.filter = function (...args) {
      if (this.length === total && this[0]?.kind === 'start') scans++;
      return filter.apply(this, args);
    };
    cmdStatus();
  } finally {
    Array.prototype.filter = filter;
    process.env.KADAN_HOME = saved.home;floor.list = saved.list;console.log = saved.log;
  }
  assert.equal(lines.length, TABLE.length);
  assert.ok(scans <= 1, `세션 ${sessions.length}개에 원장 행 훑기 ${scans}번`);
  for (const [i, [name]] of TABLE.entries()) assert.ok(lines[i].includes(wanted[i]), `${name}: ${lines[i]}`);
});

const liveRow = (home, entries, options = {}) => createDashboardRolesReader(home, {
  listSessions: () => [{session: SESSION, alive: true, pid: pidOf(entries)}], ...options});
const shown = row => [row.harness, row.model, row.startedAt, row.cwd, row.profile, row.pidState];
const wantedRow = record => [record.harness ?? null, record.model ?? null, record.t, record.cwd, 'worker', 'match'];

test('F34 역할 목록 API: 상태표·배열 두 길 모두 띄운 기록의 값을 준다', () => {
  for (const [name, entries, want] of TABLE) {
    const home = dbHome();
    // 한 건씩 붙이며 조회해, 이어 적용하는 길도 처음부터 읽은 값과 같은지 본다.
    const state = liveRow(home, entries), array = liveRow(home, entries, {readEntries: () => readLedger(home)});
    for (const entry of entries) { appendLedger(entry, home);state();array(); }
    for (const [path_, reader] of [['상태표(이어 적용)', state], ['상태표(처음)', liveRow(home, entries)],
      ['배열(이어 적용)', array], ['배열(처음)', liveRow(home, entries, {readEntries: () => readLedger(home)})]]) {
      assert.deepEqual(shown(reader().live[0]), wantedRow(entries[want]), `${name}: ${path_}`);
    }
  }
});

test('F34 역할 목록 API: 바닥 칸이 문자열이 아닌 start가 섞여도 상태표가 멈추지 않고 배열 길과 같다', () => {
  for (const floor of [{}, ['tmux'], true, 7]) {
    const home = dbHome(), entries = [L(1, 'opus', {floor}), R(2), R(3, {floor})];
    for (const entry of entries) appendLedger(entry, home);
    const [launch] = withDashState(home, view => [...view.sessionLaunches().values()]);
    assert.deepEqual([launch.launch.model, launch.floor], ['opus', 'tmux'], JSON.stringify(floor));
    for (const options of [{}, {readEntries: () => readLedger(home)}]) {
      assert.deepEqual(shown(liveRow(home, entries, options)().live[0]), wantedRow(entries[0]), JSON.stringify(floor));
    }
  }
});

test('F34 역할 목록 API: 조회 캐시가 잠긴 동안 원본 꼬리로 답해도 같다', () => {
  for (const [name, entries, want] of TABLE) {
    for (let seen = 1; seen < entries.length; seen++) {
      const home = dbHome(), reader = liveRow(home, entries);
      for (const entry of entries.slice(0, seen)) appendLedger(entry, home);
      reader();
      const lock = new DatabaseSync(path.join(home, '.cache', 'ledger-view-v3.sqlite'));
      lock.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
      try {
        for (const entry of entries.slice(seen)) { appendLedger(entry, home);reader(); }
        assert.deepEqual(shown(reader().live[0]), wantedRow(entries[want]), `${name}: ${seen}건 뒤 잠김`);
        assert.ok(reader.stats.tails > 0, '꼬리 길을 지났다');
      } finally { lock.exec('ROLLBACK');lock.close(); }
      assert.deepEqual(shown(reader().live[0]), wantedRow(entries[want]), `${name}: 잠금 풀린 뒤`);
    }
  }
});

test('F33 현황 모델: 다시 침은 모델을 지키고, 모델 없는 새 세대는 앞 세대 모델을 보이지 않는다', () => {
  for (const [name, entries, want] of TABLE) {
    const model = buildCardCenter({cards: [], entries, tree: []}).models[ROLE];
    assert.deepEqual([model?.model, model?.at], entries[want].model ? [entries[want].model, entries[want].t]
      : [undefined, undefined], name);
  }
  const stopped = [L(1, 'opus'), R(2), S(3)];
  assert.equal(buildCardCenter({cards: [], entries: stopped, tree: []}).models[ROLE].model, 'opus', '끈 뒤에도 마지막 세대의 모델');
});

// KDN-TODO-1163: 과거 원장에는 따옴표가 남은 실행기 이름이 있다. 원장은 고치지 않고 화면마다 startDisplay와 같은 이름을 보인다.
test('따옴표 섞인 과거 실행기 이름: 역할 목록 API·현황 모델이 kadan status·kadan tree와 같은 이름을 보인다', () => {
  for (const [harness, cmd, want] of [
    ["codex'", "'/opt/bin/codex' '--model' 'gpt-x'", 'codex'],
    ["'codex'", "'codex' 'resume' 'c1' '--model' 'gpt-x' --no-alt-screen", 'codex'],
    ['claude', 'claude --model opus', 'claude'],
    ['codex', undefined, 'codex'], // 명령이 없는 옛 기록은 적힌 이름 그대로다
  ]) {
    const start = L(1, 'gpt-x', {harness, cmd}), entries = cmd ? [start, R(2)] : [start];
    assert.equal(startDisplay(start).harness, want, cmd);
    const tree = buildTree(entries, {[SESSION]: {alive: true, pid: pidOf(entries)}}).flatMap(b => b.roles)[0];
    assert.equal(tree.harness, want, `트리: ${cmd}`);
    assert.equal(buildCardCenter({cards: [], entries, tree: []}).models[ROLE].harness, want, `현황 모델: ${cmd}`);
    const home = dbHome();
    for (const entry of entries) appendLedger(entry, home);
    for (const options of [{}, {readEntries: () => readLedger(home)}]) {
      assert.equal(liveRow(home, entries, options)().live[0].harness, want, `역할 목록: ${cmd}`);
    }
    assert.equal(readLedger(home).find(e => e.kind === 'start').harness, harness, '원장 기록은 그대로다');
  }
});

test('실행기 칸이 빈 기록: 현황 모델은 빈 글자, 역할 목록은 null이다(모름을 지어내지 않는다)', () => {
  for (const harness of [undefined, '']) {
    const entries = [L(1, 'gpt-x', {harness, cmd: 'mytool --model gpt-x'})], home = dbHome();
    assert.equal(buildCardCenter({cards: [], entries, tree: []}).models[ROLE].harness, '');
    for (const entry of entries) appendLedger(entry, home);
    for (const options of [{}, {readEntries: () => readLedger(home)}]) {
      assert.equal(liveRow(home, entries, options)().live[0].harness, null);
    }
  }
});

test('F37 카드 모델: stop 없이 사라진 뒤 다른 모델로 다시 띄워도 앞선 카드는 옛 모델이다', () => {
  const minute = n => Date.parse(at(n));
  const entries = [L(1, 'opus'), R(2), L(20, 'sonnet', {panePid: '2'}), R(21, {panePid: '2'})];
  const index = buildLaunchIndex(entries);
  assert.deepEqual([5, 20, 30].map(n => modelAt(index, ROLE, minute(n)).model), ['opus', 'sonnet', 'sonnet']);
  // 그 뒤 stop으로 세대가 닫히면 기존 규칙(restarted)대로 모름이다. 같은 PID의 다른 모델도 마찬가지다.
  assert.equal(modelAt(buildLaunchIndex([...entries, S(40)]), ROLE, minute(5)).reason, 'restarted');
  assert.equal(modelAt(buildLaunchIndex([L(1, 'opus'), L(20, 'sonnet')]), ROLE, minute(5)).reason, 'restarted');
});

// 종류별 화면 세 곳(트리·kadan status·현황)이 읽는 모델. entries마다 [트리, status 줄, 현황]을 돌려준다.
async function shownModels(entries) {
  const {floor} = await import('../src/floor.mjs');
  const {cmdStatus} = await import('../src/commands/status.mjs');
  const home = dbHome(), saved = {home: process.env.KADAN_HOME, list: floor.list, log: console.log}, lines = [];
  for (const entry of entries) appendLedger(entry, home);
  try {
    process.env.KADAN_HOME = home;
    floor.list = () => [{session: SESSION, pid: pidOf(entries), attached: '0', created: 1_700_000_000}];
    console.log = line => lines.push(line);
    cmdStatus();
  } finally {
    process.env.KADAN_HOME = saved.home;floor.list = saved.list;console.log = saved.log;
  }
  const role = buildTree(entries, {[SESSION]: {alive: true, pid: pidOf(entries)}}).flatMap(b => b.roles)[0];
  return [role.model, lines[0].split(' · ').at(-2), buildCardCenter({cards: [], entries, tree: []}).models[ROLE]?.model ?? '모름'];
}

test('-m으로 띄운 역할: 트리·status·현황이 모두 실제 모델을 보인다(모델 칸이 빈 옛 기록과 새 기록)', async () => {
  const cmd = 'codex -m gpt-6-sol';
  const old = L(1, null, {harness: 'codex', cmd}), fresh = {...R(1), ...describeStartCmd(cmd)};
  assert.equal(old.model, undefined);
  assert.equal(fresh.model, 'gpt-6-sol');
  const all = model => [model, model, model];
  assert.deepEqual(await shownModels([old]), all('gpt-6-sol'), '옛 기록');
  assert.deepEqual(await shownModels([fresh]), all('gpt-6-sol'), '새 기록');
  assert.deepEqual(await shownModels([old, R(2)]), all('gpt-6-sol'), '다시 침');
  assert.deepEqual(await shownModels([old, S(2), R(3)]), all('모름'), '명령 없는 새 세대는 빌리지 않는다');
  // 모델이 없거나 등록 실행기가 아닌 명령은 지어내지 않고, 적힌 모델 칸이 있으면 그 값이 먼저다.
  assert.deepEqual(await shownModels([L(1, null, {harness: 'codex', cmd: 'codex -p lite'})]), all('모름'));
  assert.deepEqual(await shownModels([L(1, null, {harness: 'python3', cmd: 'python3 -m http.server'})]), all('모름'));
  assert.deepEqual(await shownModels([L(1, 'b', {harness: 'codex', cmd: 'codex -m a "--model b"'})]), all('b'));
});

test('카드 모델: stop 없이 사라진 뒤 명령 없는 새 세대가 붙으면 뒤 카드는 앞 세대 모델을 빌리지 않는다', () => {
  const minute = n => Date.parse(at(n));
  const read = (entries, n) => {
    const got = modelAt(buildLaunchIndex(entries), ROLE, minute(n));
    return got.model ?? got.reason;
  };
  const lost = [L(1, 'opus'), R(10, {panePid: '2'})];
  assert.deepEqual([5, 15].map(n => read(lost, n)), ['opus', 'no-launch']);
  assert.equal(modelAt(buildLaunchIndex(lost), ROLE, minute(5)).alive, false);
  assert.deepEqual([5, 15].map(n => read([L(1, 'opus'), R(10)], n)), ['opus', 'opus'], '같은 PID 재사용은 그대로');
  assert.deepEqual([5, 15].map(n => read([L(1, 'opus'), R(10, {floor: 'herdr'})], n)), ['opus', 'no-launch'], '다른 바닥');
  // 그 뒤 다시 침·stop은 이미 닫힌 세대를 건드리지 않고, 명령 있는 start부터 새 세대다.
  const after = [...lost, R(11, {panePid: '2'}), S(20), L(30, 'sonnet', {panePid: '3'})];
  assert.deepEqual([5, 15, 25, 35].map(n => read(after, n)), ['opus', 'no-launch', 'no-launch', 'sonnet']);
  // 닫히기 전 세대에 다른 PID로 띄운 기록이 둘이어도, 닫힘 때문에 앞 카드가 모름(restarted)이 되지 않는다(F37 유지).
  const twice = [L(1, 'opus'), L(20, 'sonnet', {panePid: '2'}), R(30, {panePid: '3'})];
  assert.deepEqual([5, 25, 35].map(n => read(twice, n)), ['opus', 'sonnet', 'no-launch']);
});

// KDN-TODO-287·059: 따옴표가 일부만 붙은 시작 명령의 실행기 이름. 새 기록·과거 기록 표시·감시 판정이 같은 답을 내야 한다.
// recorded는 고치기 전 코드가 그 명령에 실제로 적던 값이다(과거 원장 줄은 고치지 않는다).
const NAMES = [
  // [명령, 과거에 적힌 이름, 표시할 이름, 감시가 읽을 이름]
  ["'/opt/bin/codex' '--model' 'gpt-x' -c k=v", "codex'", 'codex', 'codex'],
  ["'/opt/bin/claude' --settings '/path/s.json' --model claude-opus-5-5", "claude'", 'claude', 'claude'],
  ['"/opt/my tools/claude" --model m', 'my', 'claude', 'claude'],
  ["KT_DIR='/a b' '/opt/bin/claude' --model m", "claude'", 'claude', 'claude'],
  ["'/opt/bin/kadan-claude' --model m", "kadan-claude'", 'kadan-claude', 'kadan-claude'],
  ['claude --model m', 'claude', 'claude', 'claude'],
  ['claude "a && b"', 'claude', 'claude', 'claude'],
  // 셸로 감싸거나 결합했거나 확실하지 않은 명령: 감시는 Claude로 읽지 않는다.
  ["sh -c 'claude --model m'", 'sh', 'sh', 'sh'],
  ['bash -lc "claude --model m"', 'bash', 'bash', 'bash'],
  ['env A=1 claude --model m', 'env', 'env', 'env'],
  ['exec claude --model m', 'exec', 'exec', 'exec'],
  ['claude --model m && echo x', 'claude', 'claude', null],
  ["'/opt/bin/claude' --model m && echo x", "claude'", 'claude', null],
  ['claude --model m; rm x', 'claude', 'claude', null],
  ['claude --model $M', 'claude', 'claude', null],
  ["'/opt/bin/claude --model m", 'claude', 'claude', null],
  ["claude 'open", 'claude', 'claude', null],
  ["'claude --model m'", "'claude", "'claude", null],
  // claude가 아닌 이름은 화면을 읽기만 하는 판정(보안필터)에 쓰여, 못 읽는 명령이면 예전처럼 적힌 값을 둔다.
  ['codex -m gpt-6-sol; rm x', 'codex', 'codex', 'codex'],
];

test('TODO-287·059: 따옴표가 섞인 명령도 새 기록·과거 기록 표시·감시가 같은 실행기 이름을 읽는다', () => {
  for (const [cmd, recorded, shown, watched] of NAMES) {
    assert.equal(describeStartCmd(cmd).harness, shown, `새 기록: ${cmd}`);
    assert.equal(startDisplay({harness: recorded, cmd}).harness, shown, `과거 기록 표시: ${cmd}`);
    for (const harness of [recorded, shown]) {
      const entries = [L(1, null, {harness, cmd}), R(2)];
      assert.equal(collectRoles(floorOf(entries), entries).observations.get(SESSION).harness, watched, `감시(${harness}): ${cmd}`);
    }
  }
  // 명령이 없는 옛 기록은 적힌 값을 그대로 쓴다. 따옴표가 남은 이름은 확실하지 않아 감시가 claude로 읽지 않는다.
  for (const [harness, watched] of [['claude', 'claude'], ["claude'", "claude'"]]) {
    const entries = [L(1, null, {harness, cmd: undefined})];
    assert.equal(collectRoles(floorOf(entries), entries).observations.get(SESSION).harness, watched, harness);
  }
});

test('TODO-287: 따옴표가 일부만 붙은 명령의 모델도 새 기록과 과거 기록 표시가 같다', () => {
  const cmd = "'/opt/bin/codex' '--model' 'gpt-x' -c k=v";
  assert.equal(describeStartCmd(cmd).model, 'gpt-x');
  assert.deepEqual(startDisplay({harness: "codex'", cmd}), {harness: 'codex', model: 'gpt-x', family: 'gpt'});
});

test('54347237-1: 대소문자만 다른 CLAUDE는 정확한 claude가 아니라 감시가 실행기로 읽지 않는다', () => {
  for (const [cmd, recorded] of [["'/opt/bin/CLAUDE' --model m", "CLAUDE'"], ["'/opt/bin/kadan-CLAUDE' --model m", "kadan-CLAUDE'"],
    ['CLAUDE --model m', 'CLAUDE'], ['kadan-CLAUDE --model m', 'kadan-CLAUDE'], ['Claude --model m', 'Claude']]) {
    for (const harness of [recorded, recorded.replace("'", ''), undefined]) {
      const entries = [L(1, null, {harness, cmd})];
      assert.equal(collectRoles(floorOf(entries), entries).observations.get(SESSION).harness, null, `${harness}: ${cmd}`);
    }
  }
});

test('54347237-2: 빈칸 든 경로를 따옴표로 감싸고 옵션에 셸 확장이 있어도 표시 이름은 읽고, 감시는 claude로 읽지 않는다', () => {
  for (const cmd of ['"/opt/my tools/claude" --settings "$HOME/s.json" --model opus', "'/opt/my tools/claude' --settings ~/s.json --model opus",
    'KT_DIR=/a "/opt/my tools/claude" --settings "$HOME/s.json" --model opus']) {
    assert.equal(describeStartCmd(cmd).harness, 'claude', cmd);
    assert.equal(startDisplay({harness: 'my', cmd}).harness, 'claude', cmd);
    for (const harness of ['my', 'claude']) {
      const entries = [L(1, null, {harness, cmd})];
      assert.notEqual(collectRoles(floorOf(entries), entries).observations.get(SESSION).harness, 'claude', `${harness}: ${cmd}`);
    }
  }
  // 명령 전체를 감싼 낱말은 이름이 아니라 옵션 글자를 옮기지 않는다.
  assert.equal(describeStartCmd("'/opt/bin/claude --model secret' $X").harness, 'claude');
  assert.equal(describeStartCmd("'claude --model secret' $X").harness, "'claude");
});
