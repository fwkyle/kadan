// 호출부가 아는 home을 넘기지 않아 기본 홈(~/.kadan)으로 풀리던 쓰기 5곳·읽기 9곳의 회귀 시험(TODO:KDN-TODO-929·930).
// 기본 홈은 가짜 HOME의 `.kadan`이다. 진짜 ~/.kadan은 보지 않는다. 자식은 시험 표시·KADAN_HOME 없이 띄워 저장 관문이 막아 준 것이
// 아니라 넘긴 home을 쓴 것임을 보인다. 자식 장면은 모두 가짜 바닥이나 가짜 tmux이고, 실제 tmux는 아래 한 시험만 격리 실행기 소켓으로 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {settingsPath} from '../src/runner-settings.mjs';
import {claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {SPOOL_FILE} from '../src/stop-hook-spool.mjs';
import {AUTO_CONTINUE_RESUME_OFF} from '../src/watch-auto-continue-resume.mjs';
import {escalationMessage} from '../src/watch-mail.mjs';
import {saveMailBody} from '../src/ledger.mjs';
import {currentSocket, tmux, tmuxFloor} from '../src/floor-tmux.mjs';
import {commandWords} from '../src/ai-identity.mjs';
import {makeHerdrFloor} from '../src/floor-herdr.mjs';
import {runWaitLoop} from '../src/cli-wait-done.mjs';

const child = path.join(path.dirname(fileURLToPath(new URL(import.meta.url))), 'helpers/home-passing-child.mjs');

function fakeUser(t) {
  const user = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-home-passing-')));
  t.after(() => fs.rmSync(user, {recursive: true, force: true}));
  assert.notEqual(user, fs.realpathSync(os.userInfo().homedir));
  const bin = path.join(user, 'bin'), home = path.join(user, 'given-home');
  fs.mkdirSync(bin); fs.mkdirSync(home);
  // 자식이 실수로 바깥 명령을 불러도 사용자 화면·운영 tmux·모델 도구에 닿지 않게 한다.
  for (const name of ['osascript', 'tmux', 'ocx', 'codex', 'claude'])
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  return {user, home, live: path.join(user, '.kadan'), PATH: `${bin}${path.delimiter}${process.env.PATH}`};
}
// how: given = home 인자만(환경 없음) · omit = 인자를 생략하고 KADAN_HOME만 · same = 둘 다 같은 홈(운영 꼴, home === ledgerHome()).
function run(f, scene, how = 'given', extraEnv = {}) {
  const r = spawnSync(process.execPath, [child, scene, how === 'omit' ? '-' : f.home], {
    encoding: 'utf8', timeout: 60_000,
    env: {PATH: f.PATH, HOME: f.user, TMPDIR: f.user, KADAN_NOTIFY: 'off', KADAN_WINDOW: 'none',
      KADAN_SOCKET: 'kadan-home-passing-none',
      ...(how === 'given' ? {} : {KADAN_HOME: f.home}), ...extraEnv}});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
const put = (file, text) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); };
const settings = (model, extra = {}) => {
  const slot = {runner: 'claude', model: 'claude-opus-5-5', effort: 'high'}, next = [{runner: 'codex', model}];
  return JSON.stringify({version: 1, revision: 1, activePreset: 'main',
    runners: {claude: {spawn: 'claude --model {model} --effort {effort}'},
      codex: {spawn: 'codex --model {model}', models: [{model}]}},
    presets: {main: {roles: {worker: slot, conductor: slot}, fallback: {worker: next, conductor: next}}},
      ...extra});
};
const spoolRow = result => `${JSON.stringify({at: '2026-12-24T00:00:30.000Z', role: 'qa-worker',
  harness: 'claude', taskId: 'task', result})}\n`;
const absent = f => assert.equal(fs.existsSync(f.live), false,
  `기본 홈에 파일이 생겼다: ${fs.existsSync(f.live) ? fs.readdirSync(f.live) : ''}`);

// ---- 쓰기 5곳 ----
const writes = {
  choice: (f, {result}) => {
    assert.equal(result.copies.length, 1);
    assert.ok(result.copies[0].keys > 0, '키를 보낸 시도라야 표본을 남긴다');
    assert.equal(path.dirname(result.copies[0].screenLog), path.join(f.home, 'diagnostics', 'account-copy'));
    assert.ok(fs.existsSync(result.copies[0].screenLog));
  },
  send: (f, {result: {notified, ...rest}}, how) => {
    assert.deepEqual(rest, {rows: 5, bodies: 5, instructions: 'applied', sent: 5});
    if (how === 'given') assert.deepEqual(notified, [f.home], '인계 통지도 아는 home을 넘긴다');
  },
  // omit은 snapshotHome도 생략한다: 완료는 지금처럼 원장 홈에 적고 화면은 저장하지 않는다.
  wait: (f, {result}, how) => assert.deepEqual(result,
    {rows: ['start', 'plan', 'done', 'done'], done: 'done', quiet: 'quiet', snapshots: how === 'omit' ? 0 : 1}),
  hierarchy: (f, {result}) => assert.deepEqual(result,
    {results: [true, true, true], table: {'qa-boss': '@user', 'qa-top': '@user', 'qa-new': 'qa-top',
      'qa-hand': 'qa-boss'}}),
  stophook: (f, {result}) => assert.deepEqual(result, {wrote: 1, lines: 1}),
};
for (const [scene, check] of Object.entries(writes)) {
  for (const [how, name] of Object.entries({given: '넘긴 home에만', omit: 'home을 생략하면 지금처럼 KADAN_HOME에',
    same: '운영 꼴도 그 홈에만'})) {
    test(`쓰기 ${scene}: ${name} 쓰고 기본 홈에는 아무것도 없다`, t => {
      const f = fakeUser(t), seen = run(f, scene, how);
      absent(f);
      assert.deepEqual(seen.touched, [], '기본 홈에 닿지 않았다');
      check(f, seen, how);
    });
  }
}

test('쓰기 floor-tmux: 바닥이 받은 home에 tmux 설정·출력 기록을 만들고, 그 세션의 Stop 훅도 그 홈을 쓴다', t => {
  const envHome = process.env.KADAN_HOME, home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-floor-home-'));
  const mine = [];
  assert.match(currentSocket(), /^kadan-test-/u, '격리 실행기의 소켓에서만 돈다');
  t.after(() => {
    for (const session of mine) if (tmuxFloor.alive(session)) tmuxFloor.stop(session);
    fs.rmSync(home, {recursive: true, force: true});
  });
  // 실제 tmux에 넘긴 인자를 적는 껍데기: 어느 설정 파일(-f)로 여는지와 운영 꼴의 인자가 그대로인지 본다.
  const shim = path.join(home, 'shim'), log = path.join(shim, 'argv.log'), PATH = process.env.PATH;
  const real = spawnSync('/usr/bin/which', ['tmux'], {encoding: 'utf8'}).stdout.trim();
  put(path.join(shim, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`);
  fs.chmodSync(path.join(shim, 'tmux'), 0o755);
  process.env.PATH = `${shim}${path.delimiter}${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const openedWith = role => fs.readFileSync(log, 'utf8').split('\n')
    .find(line => line.includes('new-session') && line.includes(`kadan-${role}`));
  const before = fs.readdirSync(envHome).sort();
  const envOf = session => tmux(['show-environment', '-t', `=${session}`, 'KADAN_HOME']).stdout.trim();
  const create = (role, extra) => {
    const session = `kadan-${role}`; mine.push(session);
    return tmuxFloor.create({session, role, cwd: os.tmpdir(), cmd: 'sleep 30', ...extra});
  };
  const given = create('home-given', {home});
  assert.ok(given.outputLog.startsWith(path.join(home, 'out', 'kadan-home-given') + path.sep), given.outputLog);
  assert.ok(fs.existsSync(path.join(home, 'tmux.conf')));
  assert.deepEqual(fs.readdirSync(envHome).sort(), before, '환경의 홈에는 새 파일이 없다');
  assert.equal(envOf('kadan-home-given'), `KADAN_HOME=${home}`);
  assert.ok(openedWith('home-given').includes(`-f ${path.join(home, 'tmux.conf')} `));
  // 생략과 운영 꼴(넘긴 home이 환경의 홈과 같음)은 지금과 같다: 환경의 홈에 쓰고, 세션이 물려받는 값도 환경의 값 그대로다.
  for (const [role, extra] of [['home-omitted', {}], ['home-same', {home: envHome}]]) {
    const made = create(role, extra);
    assert.ok(made.outputLog.startsWith(path.join(envHome, 'out', `kadan-${role}`) + path.sep), made.outputLog);
    assert.equal(envOf(`kadan-${role}`), `KADAN_HOME=${envHome}`);
  }
  assert.ok(openedWith('home-omitted').includes(`-f ${path.join(envHome, 'tmux.conf')} `));
  assert.equal(openedWith('home-same').replaceAll('home-same', 'home-omitted'), openedWith('home-omitted'),
    '운영 꼴의 tmux 인자는 생략했을 때와 글자까지 같다');
});

// 인자만 적는 가짜 tmux: 조회는 모두 성공하고 pane PID는 4242다. 실제 서버를 띄우지 않는다.
function fakeTmux(f) {
  const file = path.join(f.user, 'bin', 'tmux');
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${f.user}/tmux-argv.log'\n`
    + `case "$*" in *pane_in_mode*) echo 0;; *pane_dead*) echo '4242|0';; *display-message*) echo 4242;;\n`
    + `*list-panes*) echo '100 s 200';; *capture-pane*) echo '화면';; esac\nexit 0\n`, {mode: 0o755});
}
const CREATE_CALLS = ['new-session', 'has-session', 'pipe-pane', 'display-message'];
for (const [name, extraEnv] of [['시험 표시 없음', {}], ['KADAN_TEST_RUN=1', {KADAN_TEST_RUN: '1'}]]) {
  test(`쓰기 floor-tmux(KADAN_HOME 없음, ${name}): create의 모든 tmux 호출이 넘긴 home의 설정만 쓴다`, t => {
    // 시험 표시가 있을 때 기본 홈을 다시 풀면 세션을 띄운 뒤 던져 세션만 남았다. 끝까지 돌아오면 남기지 않는다.
    const f = fakeUser(t); fakeTmux(f);
    put(path.join(f.live, 'tmux.conf'), '# 기본 홈의 설정\n');
    const {result: {mine, before, omitted, same}} = run(f, 'floor', 'given', extraEnv);
    assert.equal(mine.pid, '4242');
    assert.equal(mine.argv.length, CREATE_CALLS.length);
    CREATE_CALLS.forEach((call, i) => {
      assert.ok(mine.argv[i].includes(` ${call} `), mine.argv[i]);
      assert.ok(mine.argv[i].includes(` -f ${path.join(f.home, 'tmux.conf')} `), mine.argv[i]);
    });
    assert.equal(before, 0, '기본 홈에 닿지 않았다');
    if (extraEnv.KADAN_TEST_RUN) return;
    // 운영 꼴(KADAN_HOME 없음): 원장 홈을 넘겨도 생략과 글자까지 같고, 세션에 KADAN_HOME을 새로 주지 않는다.
    const plain = argv => argv.filter(line => !line.includes(' pipe-pane '));
    assert.deepEqual(plain(same.argv), plain(omitted.argv));
    assert.equal(same.argv.length, omitted.argv.length);
    assert.ok(omitted.argv[0].includes(` -f ${path.join(f.live, 'tmux.conf')} new-session `));
    assert.ok(!omitted.argv[0].includes('-e KADAN_HOME='), omitted.argv[0]);
  });
}

// ---- 남은 네 자리(TODO:KDN-TODO-968) ----
test('herdr create: 세션이 물려받는 KADAN_HOME은 넘긴 home이고, 생략과 운영 꼴은 환경의 값 그대로다', () => {
  const applied = [], cwd = '/tmp/project';
  const rpc = (_socket, method, params) => {
    if (method === 'workspace.create') return {workspace: {workspace_id: 'ws'}, tab: {tab_id: 'tab'}};
    if (method === 'layout.apply') { applied.push(params.root.env); return {layout: {tab_id: 'tab', root: {pane_id: 'pane'}}}; }
    if (method === 'session.snapshot') return {snapshot: {panes: [{workspace_id: 'ws', tab_id: 'tab', pane_id: 'pane', terminal_id: 'term', cwd}]}};
    if (method === 'pane.process_info') return {process_info: {shell_pid: 789}};
    if (method === 'agent.get') return {agent: {agent_status: 'idle'}};
    throw new Error(method);
  };
  const env = {KADAN_HOME: '/h/env', KADAN_HERDR_SOCKET: '/tmp/sessions/qa/herdr.sock', KADAN_ROLE: 'parent', PATH: '/bin'};
  const create = extra => { makeHerdrFloor({env, rpc, entries: () => []}).create({session: 'kadan-qa', role: 'qa', cwd, cmd: 'sleep 1', ...extra});
    return applied.at(-1); };
  const omitted = create({});
  assert.equal(omitted.KADAN_HOME, '/h/env');
  assert.deepEqual(create({home: '/h/given'}), {...omitted, KADAN_HOME: '/h/given'}, '다른 값은 그대로다');
  for (const home of ['/h/env', null, '']) assert.deepEqual(create({home}), omitted, String(home));
  assert.equal(env.KADAN_HOME, '/h/env', '넘겨받은 환경은 고치지 않는다');
});

const confOf = line => / -f (\S+) /u.exec(line)?.[1] ?? null;
for (const how of ['given', 'same']) {
  test(`대시보드 비동기 tmux(${how}): 판독기가 받은 home의 설정만 쓰고 기본 홈은 보지 않는다`, t => {
    const f = fakeUser(t); fakeTmux(f);
    for (const dir of [f.live, f.home]) put(path.join(dir, 'tmux.conf'), '');
    const {result: {mine, before, both, other}} = run(f, 'wall', how);
    assert.ok(mine.some(line => line.includes(' list-sessions ')) && mine.some(line => line.includes(' list-panes ')), mine.join('\n'));
    for (const line of mine) assert.equal(confOf(line), path.join(f.home, 'tmux.conf'), line);
    // KADAN_HOME이 있으면 운영 바닥 보호(live-floor-guard.mjs)가 기본 홈과 같은 폴더인지만 본다. 파일은 읽지 않는다.
    assert.deepEqual(before, how === 'same' ? ['statSync .'] : []);
    // 두 홈의 판독기를 겹쳐 불러도 앞 홈의 진행 중인 조회나 기억한 값을 나눠 쓰지 않는다.
    for (const call of [' list-sessions ', ' list-panes ']) {
      const seen = both.filter(line => line.includes(call)).map(confOf);
      assert.ok(seen.includes(path.join(other, 'tmux.conf')), `${call}: ${both.join('\n')}`);
    }
  });
}
test('대시보드 비동기 tmux: home을 생략하면 지금처럼 원장 홈의 설정을 쓴다', t => {
  const f = fakeUser(t); fakeTmux(f);
  put(path.join(f.home, 'tmux.conf'), '');
  const {result: {omitted}} = run(f, 'wall', 'omit');
  assert.deepEqual(omitted.map(confOf), [path.join(f.home, 'tmux.conf')]);
});

const claude = model => ({runner: 'claude', model, effort: 'high'});
const claudeSettings = JSON.stringify({version: 1, revision: 1, activePreset: 'main', extraReviewers: [claude('m-extra')],
  runners: {claude: {spawn: 'claude --model {model} --effort {effort}',
    models: ['m-worker', 'm-hard', 'm-next', 'm-extra'].map(model => ({model, efforts: ['high']}))}},
  presets: {main: {roles: {worker: claude('m-worker'), 'worker-hard': claude('m-hard')}, fallback: {worker: [claude('m-next')]}}}});
test('설정값 실행 명령: Stop 훅 설정은 넘긴 home의 것이고, 생략과 운영 꼴은 글자까지 같다', t => {
  const seen = {};
  for (const how of ['given', 'omit', 'same']) {
    const f = fakeUser(t), file = claudeSettingsPath(f.home);
    for (const dir of [f.live, f.home]) put(claudeSettingsPath(dir), '{}');
    put(settingsPath(f.home), claudeSettings);
    const {result, touched} = run(f, 'launch', how);
    assert.deepEqual(touched, [], how);
    for (const [name, paths] of Object.entries(result.paths)) assert.deepEqual(paths, [file], `${how} ${name}`);
    assert.deepEqual(commandWords(result.direct.worker), ['claude', '--settings', file, '--model', 'm-worker', '--effort', 'high']);
    assert.equal(result.solo, 'claude --model m-worker --effort high', 'solo에는 붙이지 않는다');
    // 발령 검사: 같은 홈에서 뜬 세션은 인자가 다르다고 경고하지 않는다.
    assert.deepEqual(result.verdicts, ['pass', 'pass', 'fallback'], how);
    seen[how] = JSON.stringify(result).replaceAll(f.home, '<home>');
  }
  assert.equal(seen.omit, seen.same);
  assert.equal(seen.given, seen.same);
});

test('계정 창 자동 선택: tmux 호출이 넘긴 home의 설정만 쓰고, 키·순서·판정은 생략했을 때와 같다', t => {
  const f = fakeUser(t); fakeTmux(f);
  for (const dir of [f.live, f.home]) put(path.join(dir, 'tmux.conf'), '');
  const {result: {mine, before, omitted, same}} = run(f, 'account');
  assert.deepEqual(before, [], '기본 홈에 닿지 않았다');
  const at = '=kadan-qa-worker', conf = dir => `-u -L kadan-home-passing-none -f ${path.join(dir, 'tmux.conf')} `;
  const live = [`has-session -t ${at}`, `display-message -p -t ${at}: #{pane_pid}|#{pane_dead}`];
  const key = name => [...live, `display-message -p -t ${at}: #{pane_in_mode}`,
    `list-clients -t ${at} -F #{client_created} #{client_activity}`, `show-options -t ${at}: -qv @kadan_human_input`,
    live[1], 'beforeKey', `send-keys -t ${at}: ${name}`];
  // 화면 읽기 → 생존 확인 두 번 → 키 셋 → 거절(허용 밖 키는 호출 없음, PID 불일치는 확인까지만, 화면 확인 없음은 호출 없음)
  const want = [`capture-pane -p -J -t ${at}:`, live[1], live[1], ...['Up', 'Down', 'Enter'].flatMap(key), ...live];
  const shape = dir => want.map(line => (line === 'beforeKey' ? line : conf(dir) + line));
  assert.deepEqual(mine.argv, shape(f.home));
  assert.deepEqual(omitted.argv, shape(f.live), '생략하면 지금처럼 원장 홈이다');
  assert.deepEqual(same, omitted, '운영 꼴은 생략과 글자까지 같다');
  assert.deepEqual(mine.seen, omitted.seen);
  assert.deepEqual(mine.seen.slice(0, 6), ['화면\n', true, false, 'sent', 'sent', 'sent']);
  assert.equal(mine.seen.length, 9);
  assert.ok(!mine.seen.includes('보냄'), '거절 셋은 그대로 거절이다');
});

test('기록할 홈의 순서: 명시 home > env의 홈이고, 빈 home(null·빈 글자)은 생략과 같다', t => {
  const f = fakeUser(t), seen = run(f, 'priority'), rows = ['start', 'plan', 'done', 'send', 1];
  assert.deepEqual(seen.result, {explicit: rows, otherUntouched: true, omitted: rows, nullish: rows, empty: rows});
  assert.deepEqual(seen.touched, []);
});

test('runWaitLoop: 기본 기록이 쓰는 snapshotHome을 record보다 먼저 받는다', () => {
  // 뒤에 선언된 매개변수를 기본값에서 읽는 꼴이 되면 바로 던진다. 순서는 동작으로 드러나지 않아 선언에서 본다.
  const source = String(runWaitLoop);
  assert.ok(source.indexOf('snapshotHome = null') < source.indexOf('record = '));
});

// ---- 읽기 9곳 ---- 기본 홈에 '읽으면 결과가 달라지는' 파일을 심는다.
const reads = {
  resume: {
    seed: dir => put(path.join(dir, AUTO_CONTINUE_RESUME_OFF), ''),
    clean: r => assert.deepEqual(r.sends, ['qa-worker'], '기본 홈의 끄기 파일을 따르지 않는다'),
    own: r => assert.deepEqual(r.sends, [], '넘긴 홈의 끄기 파일은 따른다'),
  },
  limit: {
    seed: (dir, mine) => put(settingsPath(dir), settings(mine ? 'home-model' : 'leak-model')),
    clean: r => { assert.equal(r.limits.length, 2, r.limits.join('\n'));
      for (const m of r.limits) assert.doesNotMatch(m, /대체 후보/u); },
    own: r => {
      assert.equal(r.limits.length, 2, r.limits.join('\n'));
      for (const m of r.limits) { assert.match(m, /대체 후보 1번/u); assert.doesNotMatch(m, /leak-model/u); }
      assert.ok(r.limits.some(m => /--cmd 'codex --model home-model'/u.test(m)), r.limits.join('\n'));
    },
  },
  process: {
    seed: (dir, mine) => put(settingsPath(dir), settings('m', {processWatch: {totalGb: mine ? 50 : 60,
      processGb: 50}})),
    clean: r => assert.equal(r.alerts, 1, '기본 기준(12GB)으로 판정한다'),
    own: r => assert.equal(r.alerts, 0, '넘긴 홈의 기준(50GB)으로 판정한다'),
  },
  hook: {
    seed: dir => put(claudeSettingsPath(dir), '{}'),
    clean: r => assert.equal(r.alerts, 0, "가짜 'Stop 훅 신뢰 필요' 경보가 없다"),
    own: r => assert.equal(r.alerts, 1, '넘긴 홈이 훅을 켰으면 경보가 난다'),
  },
  spool: {
    seed: (dir, mine) => put(path.join(dir, SPOOL_FILE), spoolRow(mine ? 'failed' : 'ok')),
    clean: r => assert.deepEqual(r, {done: [], report: 1}, '남의 완료 증거로 완료후보를 내거나 시작보고누락을 덮지 않는다'),
    own: r => { assert.equal(r.done.length, 1); assert.match(r.done[0][2], /\|failed$/u); assert.equal(r.report,
      0); },
  },
  recheck: {
    seed: (dir, mine) => put(path.join(dir, SPOOL_FILE), spoolRow(mine ? 'failed' : 'ok')),
    clean: r => assert.deepEqual(r, {resumed: true, enters: true}),
    own: () => {},
  },
  mail: {
    seed: (dir, mine) => put(path.join(dir, 'mail', 'feedfeed.txt'), mine ? '넘긴 홈의 본문' : '기본 홈의 본문'),
    clean: r => {
      assert.ok(r.reminders.length && r.escalated.length);
      for (const m of [...r.reminders, ...r.escalated]) assert.doesNotMatch(m, /기본 홈의 본문/u);
    },
    own: r => {
      assert.ok(r.reminders.length && r.escalated.length);
      for (const m of [...r.reminders, ...r.escalated]) assert.match(m, /넘긴 홈의 본문/u);
    },
  },
};
for (const [scene, {seed, clean, own}] of Object.entries(reads)) {
  test(`읽기 ${scene}: 넘긴 home만 읽고 기본 홈의 파일은 열지도 따르지도 않는다`, t => {
    const f = fakeUser(t);
    seed(f.live, false);
    const alone = run(f, scene);
    clean(alone.result);
    assert.deepEqual(alone.touched, [], '기본 홈에 닿지 않았다');
    const h = fakeUser(t);
    seed(h.live, false); seed(h.home, true);
    const both = run(h, scene);
    own(both.result);
    assert.deepEqual(both.touched, []);
    // 생략한 호출과 운영 꼴은 지금처럼 KADAN_HOME을 읽고, 셋이 같은 파일을 같은 횟수만 연다(주기당 읽기가 늘지 않는다).
    // 새 홈끼리 견준다: 앞 실행이 만든 저장소가 남은 홈은 여는 파일이 다르다.
    for (const how of ['omit', 'same']) {
      const g = fakeUser(t);
      seed(g.live, false); seed(g.home, true);
      const seen = run(g, scene, how);
      own(seen.result);
      assert.deepEqual(seen.touched, []);
      assert.deepEqual(seen.counts, both.counts, how);
    }
  });
}

test('KADAN_HOME이 없는 운영 꼴: 원장 홈과 세션 훅이 푸는 홈이 글자까지 같다', t => {
  // floor-tmux의 create는 두 값이 다를 때만 세션에 KADAN_HOME을 새로 준다.
  const f = fakeUser(t), seen = run(f, 'defaults');
  assert.deepEqual(seen.result, {ledger: f.live, spool: f.live});
});

test('escalationMessage: 넘긴 home의 본문을 첫 줄로 쓰고, 생략하면 지금처럼 원장 홈의 본문을 쓴다', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-escalate-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  saveMailBody('beefbeef', '원장 홈의 본문');
  saveMailBody('beefbeef', '넘긴 홈의 본문', home);
  const items = [{mail: {mailId: 'm', role: 'qa-worker', by: 'qa-boss', digest: 'beefbeef',
    t: '2026-12-24T00:00:00Z'}, kind: 'unread', minutes: 15}];
  assert.match(escalationMessage(items, home), /넘긴 홈의 본문/u);
  assert.match(escalationMessage(items), /원장 홈의 본문/u);
});
