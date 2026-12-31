import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {restartRole, STATE_CHANGED_CODE} from '../src/restart.mjs';
import {startDigest, resumeSecretary, checkpointSecretary} from '../src/secretary-resume.mjs';
import {ownerGenerations, isPreviousOwner} from '../src/owner-generation.mjs';
import {createMailGenerations} from '../src/mail-generation.mjs';
import {collectRoles} from '../src/watch-roles.mjs';
import {TABLE, settingsWith} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';
import {writeClaudeSettings} from '../src/stop-hook-settings.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666';
const CLAUDE = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';

// 가짜 바닥·가짜 프로세스로 restart 본체의 순서와 거절을 시험한다. 실제 실행기 왕복은 격리 소켓 시험(결과 문서)에서 한다.
function fixture({cmd = CLAUDE, role = 'w', cwd, profile = 'worker', files = {}, openFiles = [], held = {150: openFiles}, extraTree = [], pending = [], tmux = 'kadan-w:@3.%3'} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-user-'));
  const dir = cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restart-cwd-'));
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(homeDir, '.claude/projects/-x'), {recursive: true});
  for (const [name, value] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(homeDir, name)), {recursive: true});
    fs.writeFileSync(path.join(homeDir, name), JSON.stringify(value));
  }
  const session = `kadan-${role}`;
  const entries = [{kind: 'start', floor: 'tmux', role, session, cmd, cwd: dir, panePid: '100', roleProfile: profile, by: 'boss', t: '2026-10-14T00:00:00Z'}];
  const log = [];
  let pid = '100';
  const floor = {name: 'tmux', alive: () => true, pid: () => pid,
    stop: s => log.push(['stop', s]), create: o => { log.push(['create', o]); pid = '200'; return {panePid: '200'}; }};
  const deps = {readTable: () => new Map([[process.pid, {ppid: 1}]]), read: () => entries, record: e => { log.push(['record', e.kind]); entries.push({t: new Date().toISOString(), ...e}); },
    pendingCards: () => pending, closeWindow: () => ({}), openWindow: () => ({method: 'manual'}),
    paneInfo: () => ({panePid: '100', location: tmux}),
    // 실행기 본체(150)와 자식 도구(extraTree)를 args로 가른다. 파일은 프로세스별로 든다.
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: entries.findLast(e => e.kind === 'start').cmd}, ...extraTree],
    openFiles: pids => pids.flatMap(p => held[p] ?? []),
    processStartedAt: () => 1000,
    readJson: f => JSON.parse(fs.readFileSync(f, 'utf8')), homeDir};
  let beforeStop = () => {};
  deps.beforeStop = session => { log.push(['beforeStop', session]); return beforeStop(session); };
  const told = [];
  deps.tell = line => told.push(line);
  const run = (flags = {}, settings = settingsWith()) => restartRole({home, role, session, flags, floor, settings, deps});
  return {home, dir, entries, log, told, run, session, role, deps, floor, homeDir, setBeforeStop: fn => { beforeStop = fn; }};
}
const claudeFiles = {'.claude/sessions/150.json': {sessionId: ID, tmux: 'kadan-w:@3.%3'}, [`.claude/projects/-x/${ID}.jsonl`]: {}};

test('pid-json: restart는 뿌리 시작 시각을 조회하고 tmux 없는 새 파일만 이어 연다', () => {
  for (const stale of [false, true]) {
    const files = structuredClone(claudeFiles);
    delete files['.claude/sessions/150.json'].tmux;
    const f = fixture({files});
    fs.utimesSync(path.join(f.homeDir, '.claude/sessions/150.json'), 2000, 2000);
    const queried = [];
    f.deps.processStartedAt = pid => { queried.push(pid); return stale ? 3000000 : 1000000; };
    if (stale) {
      assert.throws(() => f.run(), /낡은 대화 정보 파일/);
      assert.deepEqual(f.log, []);
    } else {
      f.run();
      assert.match(f.entries.at(-1).cmd, new RegExp(`--resume ${ID}$`));
    }
    assert.deepEqual(queried, ['150']);
  }
});

for (const scenario of ['unchanged', 'pid-only', 'record-and-pid', 'record-same-pid', 'stop-only']) {
  test(`대화 확인 중 재시작 대상 세대: ${scenario}`, () => {
    const f = fixture({files: claudeFiles});
    const original = f.deps.readJson;
    let changed = false;
    f.deps.readJson = file => {
      const value = original(file);
      if (!changed && scenario !== 'unchanged') {
        changed = true;
        const pid = ['record-same-pid', 'stop-only'].includes(scenario) ? '100' : '999';
        if (scenario.startsWith('record-') || scenario === 'stop-only') {
          f.entries.push({kind: 'stop', role: f.role, session: f.session});
          if (scenario !== 'stop-only') f.entries.push({...f.entries[0], panePid: pid});
        }
        f.floor.pid = () => pid;
      }
      return value;
    };
    if (scenario === 'unchanged') {
      f.run();
      assert.equal(f.log.filter(([kind]) => kind === 'stop').length, 1);
    } else {
      assert.throws(() => f.run(), /PID|세대|다른 프로세스/);
      // 이제 일반 restart도 끄기 직전 확인(beforeStop)을 부른다. 끄기·만들기는 0회여야 한다.
      assert.deepEqual(f.log.filter(([kind]) => kind !== 'beforeStop'), []);
    }
  });
}

test('restart는 대화 준비 뒤 PID가 바뀌어도 기존 세션을 끄지 않는다', () => {
  const f=fixture({files:claudeFiles});
  const original=f.deps.readJson;
  f.deps.readJson=file=> {
    const value=original(file);
    f.floor.pid=()=> '999';
    return value;
  };
  assert.throws(()=>f.run(),e=>e.code==='KADAN_PID_MISMATCH');
  assert.deepEqual(f.log.filter(([kind])=>kind!=='beforeStop'),[]);
});

test('대시보드 node 명령은 AI 대화 resume 대상이 아니므로 restart 대신 stop 후 up을 쓴다', () => {
  const f=fixture({role:'대시보드',cmd:'node /fixture/cli.mjs dashboard --port 8790'});
  assert.throws(()=>f.run(),/등록 실행기·모델/);
  assert.deepEqual(f.log,[]);
});

test('claude: 같은 이름·작업 폴더·옵션으로 대화 인자만 바꿔 다시 띄우고, 끄기·원장 순서가 지켜진다', () => {
  const f = fixture({files: claudeFiles});
  const receipt = f.run();
  assert.equal(receipt.conversation, ID);
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  assert.equal(f.log[3][1].home, f.home, '바닥도 같은 홈에 기록한다');
  const [stop, start] = f.entries.slice(1);
  assert.equal(stop.kind, 'stop'); assert.equal(stop.restart, true);
  // restart의 stop에도 kadan stop과 같은 칸으로 확정한 대화와 그 세대가 남는다.
  assert.equal(stop.conversation, ID); assert.equal(stop.conversationStart, startDigest(f.entries[0]));
  assert.equal(start.kind, 'start');
  assert.equal(start.cmd, `${CLAUDE} --resume ${ID}`);
  assert.equal(start.cwd, f.dir); assert.equal(start.session, 'kadan-w'); assert.equal(start.role, 'w');
  assert.equal(start.roleProfile, 'worker'); assert.equal(start.panePid, '200');
  assert.equal(start.restartOf, startDigest(f.entries[0])); assert.equal(start.restartConversation, ID);
  assert.equal(start.conversationMode, 'resume'); assert.equal(start.model, 'claude-haiku-5-5');
  assert.equal(start.forced, undefined);
});

test('세대 회귀: restart는 우편·책임·감시 발령 세대를 끊지 않고, 이름만 재사용한 새 start는 끊는다', () => {
  const f = fixture({files: claudeFiles});
  f.entries.push({kind: 'send', role: 'w', session: 'kadan-w', taskId: 'c1', t: '2026-10-14T00:01:00Z'});
  f.run();
  const control = [...f.entries.slice(0, 2), {...f.entries.at(-1), restartOf: undefined, restartConversation: undefined, conversationMode: 'new', cmd: CLAUDE}];
  for (const [entries, previous] of [[f.entries, false], [control, true]]) {
    const generations = createMailGenerations();
    entries.forEach((e, i) => generations.apply(e, i));
    assert.equal(generations.isPrevious('w', 1), previous, '우편');
    assert.equal(isPreviousOwner(ownerGenerations(entries), 'w', '2026-10-14T00:00:30Z'), previous, '책임');
  }
  const observe = entries => {
    const live = [{session: 'kadan-w', pid: '200', alive: true}];
    return collectRoles({list: () => live, read: () => 'screen'}, entries, null, null).observations.get('kadan-w');
  };
  assert.deepEqual([...observe(f.entries).completionDispatches.keys()], ['c1'], '감시 발령');
  assert.equal(observe(control).completionDispatches.size, 0, '대조군은 비워진다');
});

test('거절은 모두 기존 세션을 끄기 전에 일어난다(stop·create 호출 0)', () => {
  const cases = {
    'codex 첫 입력 전(lock만)': fixture({cmd: CODEX, openFiles: [`/h/.codex/thread-writer-locks/${ID}.lock`]}),
    'claude tmux 자리 불일치': fixture({files: {'.claude/sessions/150.json': {sessionId: ID, tmux: 'kadan-x:@9.%9'}, [`.claude/projects/-x/${ID}.jsonl`]: {}}}),
    // #348의 누락 키는 허용하지만, 있는 키의 잘못된 값은 계속 거절한다.
    'claude tmux 필드 null': fixture({files: {
      '.claude/sessions/150.json': {sessionId: ID, tmux: null}, [`.claude/projects/-x/${ID}.jsonl`]: {},
    }}),
    'claude 대화 파일 없음': fixture({}),
    'claude 첫 입력 전(기록 미저장)': fixture({files: {'.claude/sessions/150.json': {sessionId: ID, tmux: 'kadan-w:@3.%3'}}}),
    'resume --continue 명령': fixture({cmd: `${CLAUDE} --continue`, files: claudeFiles}),
  };
  for (const [name, f] of Object.entries(cases)) {
    assert.throws(() => f.run(), Error, name);
    assert.deepEqual(f.log, [], name);
    assert.equal(f.entries.length, 1, name);
  }
});

test('표에 칸이 없는 실행기는 미지원으로 거절한다(conversation·resume 빈 칸)', () => {
  const f = fixture({cmd: 'devin --model swe-1-6-slow --permission-mode dangerous'});
  assert.throws(() => f.run(), /conversation 미지원/);
  const g = fixture({cmd: 'omo --model p/m'});
  assert.throws(() => g.run(), /omo\)|등록되지/);
  const old = fixture({cmd: CLAUDE, files: claudeFiles});
  const spawnOnly = settingsWith({claude: {spawn: TABLE.claude.spawn}});
  assert.throws(() => old.run({}, spawnOnly), /resume 미지원/);
  assert.deepEqual([f.log, g.log, old.log], [[], [], []]);
});

test('--force: 끝나지 않은 카드가 있어도 진행하고 stop·start 기록에 forced와 목록을 남긴다', () => {
  const f = fixture({files: claudeFiles, pending: ['card-1', 'card-2']});
  const receipt = f.run({force: true});
  assert.equal(receipt.forced, true);
  const [stop, start] = f.entries.slice(1);
  assert.equal(stop.forced, true); assert.deepEqual(stop.forcedTasks, ['card-1', 'card-2']);
  assert.equal(start.forced, true); assert.deepEqual(start.forcedTasks, ['card-1', 'card-2']);
  assert.deepEqual(stop.pendingTasks, ['card-1', 'card-2']); assert.deepEqual(start.pendingTasks, ['card-1', 'card-2']);
});

// 2026-11-10 [kyle] "카드있을때 리스타트할수도있자나": 옛 단언(끝나지 않은 카드가 있으면 거절)을 일부러 뒤집었다.
// restart는 대화·우편 세대·카드 책임을 이어받아 카드가 끊기지 않으므로, 거절 대신 끄기 직전 안전 지점 확인(beforeStop)을 건다.
test('카드 있음 + 쉬는 중이면 진행하고, stop·start에 pendingTasks가 남고 forced는 없다', () => {
  const f = fixture({files: claudeFiles, pending: ['card-1', 'card-2']});
  const receipt = f.run();
  assert.equal(receipt.forced, false);
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const [stop, start] = f.entries.slice(1);
  for (const entry of [stop, start]) {
    assert.deepEqual(entry.pendingTasks, ['card-1', 'card-2']);
    assert.equal(entry.forced, undefined); assert.equal(entry.forcedTasks, undefined); assert.equal(entry.accountRefresh, undefined);
  }
});

test('카드 있음 + 응답 중(beforeStop이 던짐)이면 끄기 전에 거절한다 — stop·create 0회, 원장 무변화', () => {
  const f = fixture({files: claudeFiles, pending: ['card-1']});
  f.setBeforeStop(() => { throw new Error('working: 응답 생성 중'); });
  assert.throws(() => f.run(), error => /응답 생성 중\(또는 최근 사람 입력\)이라 끄지 않았다/.test(error.message) && /--force/.test(error.message)
    && error.code !== STATE_CHANGED_CODE);
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop']);
  assert.equal(f.entries.length, 1);
});

test('--force + 응답 중이면 안전 지점 확인을 건너뛰고 진행하며 forced·forcedTasks·pendingTasks가 남는다', () => {
  const f = fixture({files: claudeFiles, pending: ['card-1']});
  f.setBeforeStop(() => { throw new Error('working: 응답 생성 중'); });
  f.run({force: true});
  assert.deepEqual(f.log.map(([kind]) => kind), ['stop', 'record', 'create', 'record']);
  const [stop, start] = f.entries.slice(1);
  for (const entry of [stop, start]) {
    assert.equal(entry.forced, true); assert.deepEqual(entry.forcedTasks, ['card-1']); assert.deepEqual(entry.pendingTasks, ['card-1']);
  }
});

test('beforeStop 장치가 없으면 일반 restart도 끄기 전에 실패 닫힘이고, --force는 장치 없이도 진행한다', () => {
  const f = fixture({files: claudeFiles});
  delete f.deps.beforeStop;
  assert.throws(() => f.run(), /beforeStop/);
  assert.equal(f.log.length, 0);
  f.run({force: true});
  assert.equal(f.log.some(([kind]) => kind === 'create'), true);
});

test('카드 없음 + 쉬는 중이면 진행하고 pendingTasks 칸이 없다(빈 배열을 쓰지 않는다)', () => {
  const f = fixture({files: claudeFiles});
  f.run();
  const [stop, start] = f.entries.slice(1);
  assert.equal('pendingTasks' in stop, false); assert.equal('pendingTasks' in start, false);
});

test('--reason: stop·start 두 사건에 다듬은 이유를 남기고, 없으면 칸 자체가 없다', () => {
  const f = fixture({files: claudeFiles});
  f.run({reason: '  모델을 바꿔서  '});
  const [stop, start] = f.entries.slice(1);
  assert.equal(stop.reason, '모델을 바꿔서'); assert.equal(start.reason, '모델을 바꿔서');
  const plain = fixture({files: claudeFiles});
  plain.run();
  const [plainStop, plainStart] = plain.entries.slice(1);
  assert.equal(plainStop.reason, undefined); assert.equal(plainStart.reason, undefined);
});

test('회복 잠금 디렉터리가 남아 있으면 거절하고, 사람이 지우면 다시 동작한다(자동으로 지우지 않는다)', () => {
  const f = fixture({files: claudeFiles});
  const lock = path.join(f.home, 'recovery', `role-${startDigest(f.session)}.lock`);
  fs.mkdirSync(lock, {recursive: true});
  f.deps.lockWaitMs = 20; // 운영 기본은 5초다(dir-lock.mjs LOCK_WAIT_MS)
  const began = Date.now();
  assert.throws(() => f.run(), /복원이 진행 중/);
  assert.ok(Date.now() - began < 3000, '넘긴 시간만 기다린다');
  assert.deepEqual(f.log, [], '남은 잠금 앞에서 끄지 않는다');
  assert.equal(f.entries.length, 1);
  fs.rmdirSync(lock); // 멈춘 잠금은 사람이 확인하고 지우는 것이 기존 규칙(dir-lock.mjs 주석)
  f.run();
  assert.equal(f.entries.at(-1).kind, 'start');
});

test('--expect-pid: 지금 세대와 같으면 진행하고, 다르면 끄기 전에 거절한다 — 같은 요청을 두 번내면 두 번째는 거절', () => {
  const f = fixture({files: claudeFiles});
  f.run({'expect-pid': '100'});
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  // 첫 실행 뒤 원장의 최신 시작은 pane PID 200이다. 옛 화면의 세대 표시(100)로 다시내면 두 번 재시작이 되므로 거절한다.
  assert.throws(() => f.run({'expect-pid': '100'}), /세대와 다르다/);
  assert.equal(f.log.filter(([kind]) => kind === 'stop').length, 1, '두 번째 요청은 기존 세션을 끄지 않는다');
  assert.equal(f.entries.filter(e => e.kind === 'start').length, 2);
  const g = fixture({files: claudeFiles});
  assert.throws(() => g.run({'expect-pid': '999'}), /세대와 다르다/);
  assert.deepEqual(g.log, []);
  assert.equal(g.entries.length, 1);
});

test('입력 대기만(끝나지 않은 카드 없음)이면 기본으로 진행하고, 두 번째 restart는 이전 대화 인자를 갈아끼운다', () => {
  const f = fixture({files: claudeFiles});
  f.run();
  fs.writeFileSync(path.join(f.homeDir, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID.replace('aaaa', 'bbbb'), tmux: 'kadan-w:@3.%3'}));
  fs.writeFileSync(path.join(f.homeDir, `.claude/projects/-x/${ID.replace('aaaa', 'bbbb')}.jsonl`), '{}');
  f.deps.paneInfo = () => ({panePid: '200', location: 'kadan-w:@3.%3'});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${CLAUDE} --resume ${ID.replace('aaaa', 'bbbb')}`);
  assert.equal(f.entries.filter(e => e.kind === 'start').length, 3);
});

test('이미 종료된 역할·죽은 pane·PID 불일치는 거절한다', () => {
  const stopped = fixture({files: claudeFiles}); stopped.entries.push({kind: 'stop', session: 'kadan-w'});
  assert.throws(() => stopped.run(), /이미 종료/);
  const dead = fixture({files: claudeFiles}); dead.floor.alive = () => false;
  assert.throws(() => dead.run(), /세션 없음/);
  const moved = fixture({files: claudeFiles}); moved.floor.pid = () => '999';
  assert.throws(() => moved.run(), /PID가 다르다/);
  for (const f of [stopped, dead, moved]) assert.deepEqual(f.log, []);
});

test('adopt처럼 갈라 연(claude --resume X --fork-session) 역할도 살아 있는 대화로 resume한다', () => {
  const f = fixture({cmd: `${CLAUDE} --resume origin --fork-session`, files: claudeFiles});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `${CLAUDE} --resume ${ID}`);
  assert.equal(f.entries.at(-1).conversationMode, 'resume');
});

test('codex: 첫 입력 뒤(rollout 열림)면 resume 명령으로 다시 띄운다', () => {
  const f = fixture({cmd: CODEX, openFiles: [`/h/.codex/sessions/2026/10/14/rollout-2026-10-14T16-35-00-${ID}.jsonl`, `/h/.codex/thread-writer-locks/${ID}.lock`]});
  f.run();
  assert.equal(f.entries.at(-1).cmd, `codex -p lite --model gpt-6-sol -c model_reasoning_effort=low resume ${ID} --no-alt-screen`);
});

// ---- 비서: kadan up과 같은 체크포인트 경로 ----
function secretaryFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-secretary-restart-'));
  const transcript = path.join(home, 'rollout-exact.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type: 'session_meta', payload: {id: 'exact-conversation', cwd: home}}) + '\n');
  const entries = [{kind: 'start', floor: 'tmux', role: '비서', session: 'kadan-비서', panePid: '20', cwd: home, roleProfile: 'secretary',
    cmd: 'codex --model test-model -c model_reasoning_effort="high" --dangerously-bypass-approvals-and-sandbox', by: '사람'}];
  let pane = {pid: '20'};
  const calls = [];
  const floor = {name: 'tmux', alive: () => Boolean(pane), pid: () => pane?.pid,
    stop: () => { calls.push('stop'); pane = null; }, create: o => { calls.push(o); pane = {pid: '30'}; return {panePid: '30'}; }};
  const deps = {readTable: () => new Map([[process.pid, {ppid: 1}]]), read: () => entries, record: e => entries.push(e), findTranscript: () => transcript, pendingCards: () => [],
    closeWindow: () => ({}), openWindow: () => ({method: 'manual'}), beforeStop: () => {}};
  return {home, entries, floor, deps, calls, setPane: v => { pane = v; }};
}

test('비서: restart와 kadan up(stop 없이 사라진 뒤 복원)이 같은 필드의 start 사건을 만든다', () => {
  const a = secretaryFixture();
  checkpointSecretary({home: a.home, floor: a.floor, read: a.deps.read, findTranscript: a.deps.findTranscript});
  a.setPane(null);
  assert.equal(resumeSecretary({home: a.home, floor: a.floor, read: a.deps.read, record: a.deps.record, startNew: () => assert.fail('새 비서')}), 'restored');
  const b = secretaryFixture();
  const receipt = restartRole({home: b.home, role: '비서', session: 'kadan-비서', flags: {}, floor: b.floor, settings: null, deps: b.deps});
  assert.equal(receipt.conversation, 'exact-conversation');
  const shape = e => { const {t, panePid, secretaryResumeSource, restartOf, ...rest} = e; return rest; };
  const upStart = a.entries.filter(e => e.kind === 'start').at(-1), restartStart = b.entries.filter(e => e.kind === 'start').at(-1);
  const sameHome = e => JSON.parse(JSON.stringify(e).replaceAll(a.home, '<H>').replaceAll(b.home, '<H>'));
  assert.deepEqual(sameHome(shape(restartStart)), sameHome(shape(upStart)));
  assert.equal(b.entries.find(e => e.kind === 'stop').restart, true);
  assert.equal(b.entries.find(e => e.kind === 'stop').conversationSkipped, 'infrastructure', '비서는 대화 번호 대상이 아니다(재개 정보가 따로 있다)');
  assert.equal(restartStart.secretaryResumeSource, startDigest(b.entries[0]));
  const generations = createMailGenerations();
  b.entries.forEach((e, i) => generations.apply(e, i));
  assert.equal(generations.isPrevious('비서', 0), false);
});

test('비서: 체크포인트를 못 만들면 끄지 않고 거절한다', () => {
  const f = secretaryFixture();
  assert.throws(() => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {}, floor: f.floor, settings: null,
    deps: {...f.deps, findTranscript: () => { throw new Error('비서 대화 파일을 하나로 확인하지 못했습니다.'); }}}), /하나로 확인/);
  assert.deepEqual(f.calls, []);
});

// 옛 단언(비서도 끝나지 않은 카드가 있으면 거절)을 2026-11-10 [kyle] 결정으로 뒤집었다. 대신 비서도 끄기 직전 안전 지점 확인을 한다.
// confirmIdleBeforeStop은 화면 상태 줄만 읽어 claude·codex 모두 판정하므로 실행기에 묶이지 않는다.
test('비서: 카드가 있어도 진행하고 pendingTasks를 남기며, 응답 중이면 끄기 전에 거절하고, --force는 확인을 건너뛴다', () => {
  const run = (f, flags = {}) => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor, settings: null, deps: f.deps});
  const ok = secretaryFixture();
  ok.deps.pendingCards = () => ['c9'];
  run(ok);
  const [stop] = ok.entries.filter(e => e.kind === 'stop'), start = ok.entries.filter(e => e.kind === 'start').at(-1);
  assert.deepEqual(stop.pendingTasks, ['c9']); assert.deepEqual(start.pendingTasks, ['c9']);
  assert.equal(stop.forced, undefined); assert.equal(start.forced, undefined);
  const busy = secretaryFixture();
  busy.deps.pendingCards = () => ['c9'];
  busy.deps.beforeStop = () => { throw new Error('working: 응답 생성 중'); };
  assert.throws(() => run(busy), /끄지 않았다/);
  assert.deepEqual(busy.calls, []); assert.equal(busy.entries.length, 1);
  run(busy, {force: true});
  assert.equal(busy.entries.filter(e => e.kind === 'start').at(-1).forced, true);
});

const ROLLOUT = id => `/h/.codex/sessions/2026/10/14/rollout-2026-10-14T16-35-00-${id}.jsonl`;
const B = '0197bbbb-1111-4222-8333-444455556666';
const PLUGIN = {pid: '160', ppid: '150', args: 'node /h/.codex/plugins/cache/x/mcp/server.mjs --stdio'};

test('대화 파일의 주인: 본체는 A lock만, 자식 도구가 B 저장 대화를 연 경우 끄기 전에 거절한다', () => {
  const f = fixture({cmd: CODEX, extraTree: [PLUGIN], held: {150: [`/h/.codex/thread-writer-locks/${ID}.lock`], 160: [ROLLOUT(B)]}});
  assert.throws(() => f.run(), /대화 파일이 없다/);
  assert.deepEqual(f.log, []);
  assert.equal(f.entries.length, 1);
});

test('대화 파일의 주인: 본체가 연 대화는 진행하고, 래퍼 아래 실제 바이너리가 연 경우도 진행한다', () => {
  const body = fixture({cmd: CODEX, extraTree: [PLUGIN], held: {150: [ROLLOUT(B)], 160: [ROLLOUT(ID)]}});
  body.run();
  assert.match(body.entries.at(-1).cmd, new RegExp(`resume ${B} --no-alt-screen$`));
  // codex 실제 트리(2026-10-14 실측): node 래퍼(.../bin/codex)가 네이티브 바이너리를 띄우고, 파일은 네이티브가 연다.
  const NATIVE = '/n/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex -p lite --model gpt-6-sol -c model_reasoning_effort=low';
  const wrapped = fixture({cmd: CODEX, held: {151: [ROLLOUT(B), `/h/.codex/thread-writer-locks/${B}.lock`]}});
  wrapped.deps.processTree = () => [{pid: '100', ppid: '1', args: 'node /n/bin/codex -p lite --model gpt-6-sol -c model_reasoning_effort=low'},
    {pid: '151', ppid: '100', args: NATIVE}, {pid: '160', ppid: '151', args: 'node /h/.codex/plugins/x/server.mjs'}];
  wrapped.run();
  assert.match(wrapped.entries.at(-1).cmd, new RegExp(`resume ${B} --no-alt-screen$`));
});

test('대화 파일의 주인: 본체 프로세스를 못 찾으면(다른 모델·다른 실행기뿐) 거절한다', () => {
  const f = fixture({cmd: CODEX, held: {150: [ROLLOUT(B)]}});
  f.deps.processTree = () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: 'codex --model other-model'}];
  assert.throws(() => f.run(), /하나의 사슬로 정할 수 없다/);
  assert.deepEqual(f.log, []);
});

test('비서: 복원 정보를 못 만들면(codex가 아닌 비서) 끄지 않고 거절한다', () => {
  const f = secretaryFixture();
  f.entries[0].cmd = 'claude --model test-model';
  assert.throws(() => restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {}, floor: f.floor, settings: null, deps: f.deps}), /지원하지 않는다/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.entries.length, 1);
});

test('비서: --reason은 checkpoint 경로의 stop·start에도 남고, --expect-pid가 다르면 끄기 전에 거절한다', () => {
  const f = secretaryFixture();
  restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {reason: '설정 변경'}, floor: f.floor, settings: null, deps: f.deps});
  assert.equal(f.entries.find(e => e.kind === 'stop').reason, '설정 변경');
  assert.equal(f.entries.filter(e => e.kind === 'start').at(-1).reason, '설정 변경');
  const g = secretaryFixture();
  assert.throws(() => restartRole({home: g.home, role: '비서', session: 'kadan-비서', flags: {'expect-pid': '999'}, floor: g.floor, settings: null, deps: g.deps}), /세대와 다르다/);
  assert.deepEqual(g.calls, []);
  assert.equal(g.entries.length, 1);
});

test('비서: restart 뒤에도 감시 발령·우편·책임이 이어지고, --force는 새 start에 forced를 남긴다', () => {
  const f = secretaryFixture();
  f.entries.push({kind: 'send', role: '비서', session: 'kadan-비서', taskId: 'sc1', t: '2026-10-14T00:01:00Z'});
  f.deps.pendingCards = () => ['sc1'];
  restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {force: true}, floor: f.floor, settings: null, deps: f.deps});
  const start = f.entries.filter(e => e.kind === 'start').at(-1);
  assert.equal(start.restartOf, startDigest(f.entries[0]));
  assert.equal(start.forced, true); assert.deepEqual(start.forcedTasks, ['sc1']);
  assert.equal(f.entries.find(e => e.kind === 'stop').forced, true);
  const live = [{session: 'kadan-비서', pid: '30', alive: true}];
  const observed = collectRoles({list: () => live, read: () => 'screen'}, f.entries, null, null).observations.get('kadan-비서');
  assert.deepEqual([...observed.completionDispatches.keys()], ['sc1']);
});

const SAME = pid => ({pid, ppid: '150', args: `codex -p lite --model gpt-6-sol -c model_reasoning_effort=low`});

test('같은 실행기 하위 에이전트: 본체는 A lock만, 맞는 자식이 B rollout을 연 경우 거절한다(사슬 갈림 아님: 자식 한 개)', () => {
  const f = fixture({cmd: CODEX, extraTree: [SAME('160')], held: {150: [`/h/.codex/thread-writer-locks/${ID}.lock`], 160: [ROLLOUT(B)]}});
  assert.throws(() => f.run(), /서로 다른 대화 2개/);
  assert.deepEqual(f.log, []);
});

test('같은 실행기 하위 에이전트: 저장된 대화 하나뿐이어도 다른 ID의 lock이 보이면 거절한다', () => {
  const f = fixture({cmd: CODEX, held: {150: [ROLLOUT(B), `/h/.codex/thread-writer-locks/${ID}.lock`]}});
  assert.throws(() => f.run(), /서로 다른 대화 2개/);
  assert.deepEqual(f.log, []);
});

test('본체 사슬: 뿌리가 둘이거나 맞는 자식이 둘로 갈리면 거절한다', () => {
  const split = fixture({cmd: CODEX, extraTree: [SAME('160'), SAME('161')], held: {150: [ROLLOUT(B)]}});
  assert.throws(() => split.run(), /하나의 사슬로 정할 수 없다/);
  const twoRoots = fixture({cmd: CODEX, held: {150: [ROLLOUT(B)]}});
  twoRoots.deps.processTree = () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: SAME('x').args}, {pid: '170', ppid: '100', args: SAME('x').args}];
  assert.throws(() => twoRoots.run(), /하나의 사슬로 정할 수 없다/);
  assert.deepEqual([split.log, twoRoots.log], [[], []]);
});

test('pid-json: 뿌리 본체의 PID 파일이 없고 자식 PID의 파일만 있으면 거절한다(claude형)', () => {
  const f = fixture({files: {'.claude/sessions/160.json': {sessionId: ID, tmux: 'kadan-w:@3.%3'}, [`.claude/projects/-x/${ID}.jsonl`]: {}},
    extraTree: [{pid: '160', ppid: '150', args: CLAUDE}]});
  assert.throws(() => f.run(), /파일이 없다/);
  assert.deepEqual(f.log, []);
});

test('정상 모양: claude·agy 단일 프로세스, codex 래퍼→네이티브(대화 하나)는 진행한다', () => {
  // 쉬는 agy의 실제 모양: 대화 .db는 열어 두지 않고 presence 잠금만 쥔다. 저장된 .db는 디스크에 있다.
  const agyHeld = {};
  const agy = fixture({cmd: 'agy --model gemini-3.8-flash-low --dangerously-skip-permissions',
    files: {[`.gemini/antigravity-cli/conversations/${ID}.db`]: {}}, held: agyHeld});
  agyHeld[150] = [`${agy.homeDir}/.gemini/antigravity-cli/presence/${ID}.lock`];
  const settings = settingsWith();
  agy.run({}, settings);
  assert.match(agy.entries.at(-1).cmd, new RegExp(`--conversation ${ID}$`));
  const claude = fixture({files: claudeFiles});
  claude.run();
  assert.match(claude.entries.at(-1).cmd, new RegExp(`--resume ${ID}$`));
});

// ---- 계정 전환 재시작(claude refresh --yes, 2026-10-23 [kyle] "카드 있어도 다시 켜") ----
test('accountRefresh: 카드가 있어도 --force 없이 켜고, 원장에는 forced 없이 reason·pendingTasks·accountSlot이 남는다', () => {
  const f = fixture({files: claudeFiles, pending: ['card-1', 'card-2']});
  const receipt = f.run({accountRefresh: true, reason: '  한도 걸려서 계정 전환  ', accountSlot: 2});
  assert.equal(receipt.accountRefresh, true); assert.equal(receipt.forced, false);
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const [stop, start] = f.entries.slice(1);
  assert.equal(stop.restart, true); assert.equal(stop.reason, 'account-refresh'); assert.equal(stop.reasonNote, '한도 걸려서 계정 전환');
  assert.equal(stop.accountRefresh, true); assert.deepEqual(stop.pendingTasks, ['card-1', 'card-2']); assert.equal(stop.accountSlot, 2);
  assert.equal(start.reason, 'account-refresh'); assert.equal(start.accountRefresh, true); assert.deepEqual(start.pendingTasks, ['card-1', 'card-2']);
  assert.equal(start.restartOf, startDigest(f.entries[0]));
  for (const entry of [stop, start]) { assert.equal(entry.forced, undefined); assert.equal(entry.forcedTasks, undefined); }
});

test('accountRefresh: 계정 번호를 못 읽으면 accountSlot 칸이 없고, 이유를 안 주면 reasonNote도 없다', () => {
  const f = fixture({files: claudeFiles});
  f.run({accountRefresh: true});
  const [stop, start] = f.entries.slice(1);
  assert.equal('accountSlot' in stop, false); assert.equal('reasonNote' in stop, false);
  assert.deepEqual(stop.pendingTasks, []); assert.equal(start.accountRefresh, true);
});

test('일반 restart: --force일 때만 forced, accountRefresh 문자열 값은 켜지 않는다(카드가 있어도 거절은 없음, 2026-11-10)', () => {
  const plain = fixture({files: claudeFiles, pending: ['card-1']});
  plain.run({accountRefresh: 'true'});
  assert.equal(plain.entries[1].accountRefresh, undefined); assert.equal(plain.entries[1].forced, undefined);
  assert.deepEqual(plain.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const forced = fixture({files: claudeFiles, pending: ['card-1']});
  forced.run({force: true});
  const [stop, start] = forced.entries.slice(1);
  assert.equal(stop.forced, true); assert.equal(stop.accountRefresh, undefined); assert.equal(start.accountRefresh, undefined);
});

test('명령줄 kadan restart로는 accountRefresh·accountSlot을 넘길 수 없다', async () => {
  const {cliRestartFlags} = await import('../src/commands/restart.mjs');
  assert.deepEqual(cliRestartFlags({accountRefresh: true, 'account-refresh': true, accountSlot: 1, 'account-slot': '1', force: true, reason: 'x'}), {force: true, reason: 'x'});
});

test('accountRefresh: 비서는 대상이 아니다(끄기 전에 거절)', () => {
  const f = fixture({role: '비서', profile: 'secretary', files: claudeFiles});
  assert.throws(() => f.run({accountRefresh: true}), /비서는 계정 전환 재시작 대상이 아니다/);
  assert.deepEqual(f.log, []);
});

test('하류 대조: accountRefresh 재시작도 우편·책임·감시 발령 세대를 이어받고 세션은 살아 있는 것으로 관측된다', () => {
  const f = fixture({files: claudeFiles, pending: ['c1']});
  f.entries.push({kind: 'send', role: 'w', session: 'kadan-w', taskId: 'c1', t: '2026-10-14T00:01:00Z'});
  f.run({accountRefresh: true, accountSlot: 3});
  const generations = createMailGenerations();
  f.entries.forEach((e, i) => generations.apply(e, i));
  assert.equal(generations.isPrevious('w', 1), false, '우편');
  assert.equal(isPreviousOwner(ownerGenerations(f.entries), 'w', '2026-10-14T00:00:30Z'), false, '책임');
  const live = [{session: 'kadan-w', pid: '200', alive: true}];
  const seen = collectRoles({list: () => live, read: () => 'screen'}, f.entries, null, null).observations.get('kadan-w');
  assert.deepEqual([...seen.completionDispatches.keys()], ['c1'], '감시 발령(카드는 그 역할에 그대로)');
  assert.equal(seen.alive, true, '세션 종료 의심 근거 없음');
});

// ---- 끄기 직전 재확인(검수 F1, PR #264) ----
test('accountRefresh: 재확인은 대화 확인·명령 조립이 끝난 뒤 stop 바로 앞에서 한 번 부른다', () => {
  const f = fixture({files: claudeFiles});
  f.run({accountRefresh: true});
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
});

test('F1 재현 2: restartRole 안 대화 확인(processTree) 중 working으로 바뀌면 끄지 않고 상태 바뀜 건너뜀 코드를 낸다', () => {
  const f = fixture({files: claudeFiles});
  let screen = 'idle';
  const tree = f.deps.processTree;
  f.deps.processTree = pid => { screen = 'working'; return tree(pid); };
  f.setBeforeStop(() => { if (screen !== 'idle') throw new Error('working: 응답 생성 중'); });
  assert.throws(() => f.run({accountRefresh: true}), error => error.code === STATE_CHANGED_CODE && /건너뜀: 확인 뒤 상태 바뀜\(working/.test(error.message));
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop']);
  assert.equal(f.entries.length, 1, '원장 무변화');
});

test('사람 입력 직후(checkHumanIdle 거절)·판정 불가면 끄지 않는다', () => {
  for (const message of ['입력 중: 사람이 최근 입력함', '판정 불가: 화면을 읽지 못함']) {
    const f = fixture({files: claudeFiles});
    f.setBeforeStop(() => { throw new Error(message); });
    assert.throws(() => f.run({accountRefresh: true}), error => error.code === STATE_CHANGED_CODE && error.message.includes(message));
    assert.equal(f.log.some(([kind]) => kind === 'stop' || kind === 'create'), false);
  }
});

test('accountRefresh인데 재확인 장치가 없으면 끄지 않는다', () => {
  const f = fixture({files: claudeFiles});
  delete f.deps.beforeStop;
  assert.throws(() => f.run({accountRefresh: true}), /beforeStop/);
  assert.equal(f.log.length, 0);
});

// 옛 단언(일반 restart는 재확인을 부르지 않는다)을 2026-11-10 [kyle] 결정으로 뒤집었다 — 이제 --force만 재확인을 건너뛴다.
test('일반 restart도 재확인을 한 번 부르고, --force는 부르지 않는다', () => {
  const f = fixture({files: claudeFiles});
  f.run();
  assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
  const g = fixture({files: claudeFiles});
  g.setBeforeStop(() => { throw new Error('부르면 안 됨'); });
  g.run({force: true});
  assert.deepEqual(g.log.map(([kind]) => kind), ['stop', 'record', 'create', 'record']);
});

test('restart는 로티 탭을 셸 폴더가 아니라 마지막 start의 작업 폴더로 연다', () => {
  const f = fixture({files: claudeFiles});
  const opened = [];
  f.deps.openWindow = options => { opened.push(options); return {method: 'manual'}; };
  assert.notEqual(path.resolve(f.dir), process.cwd());
  f.run();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].cwd, f.dir);
});

// ---- PR #360 검수 F1: 안전 지점 확인은 마지막 원장 읽기 뒤, floor.stop 바로 앞이다 ----
// 수정 전에는 확인 → 원장 다시 읽기 → 끄기 순서라, 읽는 동안 응답을 시작하거나 사람이 입력한 역할을 껐다.
// 지연은 실제로 기다리지 않고, 끄기 전 마지막 deps.read 안에서 화면·입력 상태를 바꾸는 것으로 재현한다.
const IDLE_SCREEN = '›', WORKING_SCREEN = '• Working (1s • esc to interrupt)';
function racePair(target) {
  const make = () => target === 'secretary' ? secretaryFixture() : fixture({files: claudeFiles, pending: ['card-x']});
  const run = (f, flags) => target === 'secretary'
    ? restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags, floor: f.floor, settings: null, deps: f.deps})
    : f.run(flags);
  return {make, run};
}
// 끄기 전까지 deps.read가 몇 번 불리는지 먼저 세고(정상 실행), 새 fixture에서 그 마지막 읽기 때 상태를 바꾼다.
function readsBeforeStop(target, flags) {
  const {make, run} = racePair(target);
  const f = make();
  let reads = 0, atStop = null;
  const read = f.deps.read, stop = f.floor.stop;
  f.deps.read = () => { reads++; return read(); };
  f.floor.stop = (...args) => { atStop ??= reads; return stop(...args); };
  run(f, flags);
  return atStop;
}
for (const target of ['role', 'secretary']) {
  for (const change of ['working', 'human']) {
    test(`F1: ${target} — 끄기 전 마지막 원장 읽기 도중 ${change}로 바뀌면 끄지 않고 거절한다`, async () => {
      const {confirmIdleBeforeStop} = await import('../src/commands/restart.mjs');
      const last = readsBeforeStop(target, {});
      assert.ok(last >= 1);
      const {make, run} = racePair(target);
      const f = make();
      let reads = 0, busy = false, stops = 0;
      const read = f.deps.read, stop = f.floor.stop;
      f.deps.read = () => { if (++reads === last) busy = true; return read(); };
      f.deps.beforeStop = () => confirmIdleBeforeStop('fixture', {
        read: () => busy && change === 'working' ? WORKING_SCREEN : IDLE_SCREEN,
        assertHumanIdle: () => { if (busy && change === 'human') throw Object.assign(new Error('active'), {code: 'KADAN_HUMAN_ACTIVE'}); }});
      f.floor.stop = (...args) => { stops++; return stop(...args); };
      assert.throws(() => run(f, {}), /끄지 않았다/);
      assert.equal(stops, 0, '끄기 0회');
      assert.equal(f.entries.some(e => e.kind === 'stop'), false, '원장 stop 없음');
      assert.equal(f.entries.filter(e => e.kind === 'start').length, 1, '새 start 없음');
    });
  }
}

test('F1: accountRefresh도 마지막 원장 읽기 도중 working으로 바뀌면 STATE_CHANGED_CODE 건너뜀으로 끝나고 끄지 않는다', () => {
  const last = readsBeforeStop('role', {accountRefresh: true});
  const f = fixture({files: claudeFiles, pending: ['card-x']});
  let reads = 0, busy = false;
  const read = f.deps.read;
  f.deps.read = () => { if (++reads === last) busy = true; return read(); };
  f.setBeforeStop(() => { if (busy) throw new Error('working: 응답 생성 중'); });
  assert.throws(() => f.run({accountRefresh: true, force: true}),
    error => error.code === STATE_CHANGED_CODE && /건너뜀: 확인 뒤 상태 바뀜\(working/.test(error.message));
  assert.equal(f.log.some(([kind]) => kind === 'stop' || kind === 'create' || kind === 'record'), false);
  assert.equal(f.entries.length, 1);
});

test('F1 호출 순서: 원장 읽기 → 확인 → stop이고, 확인과 stop 사이에 다른 dep·바닥 호출이 없다(일반·비서)', () => {
  for (const target of ['role', 'secretary']) {
    const {make, run} = racePair(target);
    const f = make();
    const trace = [];
    for (const [owner, label] of [[f.deps, 'deps'], [f.floor, 'floor']]) {
      for (const [name, fn] of Object.entries(owner)) {
        if (typeof fn !== 'function') continue;
        owner[name] = (...args) => { trace.push(`${label}.${name}`); return fn(...args); };
      }
    }
    run(f, {});
    const confirmAt = trace.indexOf('deps.beforeStop'), stopAt = trace.indexOf('floor.stop');
    assert.equal(trace.filter(name => name === 'deps.beforeStop').length, 1, target);
    assert.equal(stopAt, confirmAt + 1, `${target}: 확인 바로 다음이 stop — ${trace.join(' → ')}`);
    assert.ok(trace.lastIndexOf('deps.read', confirmAt) >= 0 && !trace.slice(confirmAt, stopAt).includes('deps.read'), target);
  }
});

// 새 세션을 만든 뒤 start 기록이 실패하면 시작 기록 없는 세션이 남아 감시와 다음 start가 꼬인다.
// 방금 만든 세션(pane PID가 같음)일 때만 닫고, 아니거나 모르면 두고 알린다(잠긴 규칙 4). 앞의 stop 기록은 성공한다.
function startRecordFails(change = () => {}) {
  const f = fixture({files: claudeFiles});
  const record = f.deps.record;
  f.deps.record = e => { if (e.kind === 'start') throw new Error('injected ledger failure'); record(e); };
  // 창을 여는 때는 새 세션을 만든 뒤, 기록하기 전이다. 그 사이의 변화를 여기서 넣는다.
  f.deps.openWindow = () => { change(f); return {method: 'manual'}; };
  return f;
}
const kinds = f => f.log.map(([kind]) => kind).filter(kind => kind !== 'beforeStop');

test('start 기록 실패: 방금 만든 세션을 닫고 다시 열기 안내와 함께 실패한다', () => {
  const f = startRecordFails();
  assert.throws(() => f.run(), /시작 기록 실패 — 방금 만든 kadan-w을 닫았다.*injected ledger failure.*kadan wake w/s);
  assert.deepEqual(kinds(f), ['stop', 'record', 'create', 'stop'], '옛 세션 끄기 → stop 기록 → 새 세션 → 새 세션 닫기');
  assert.deepEqual(f.entries.map(e => e.kind), ['start', 'stop']);
  assert.equal(f.entries[1].conversation, ID, '다시 열 대화 번호는 stop 기록에 남아 있다');
});

for (const [name, change, reason] of [
  ['현재 PID 조회 실패', f => { f.floor.pid = () => { throw new Error('tmux 조회 실패'); }; }, /확인하지 못해 닫지 않았다/],
  ['현재 PID가 없음', f => { f.floor.pid = () => null; }, /확인하지 못해 닫지 않았다\(만든 pane PID 200, 지금 모름\)/],
  ['같은 이름의 다른 프로세스', f => { f.floor.pid = () => '999'; }, /만든 프로세스\(pane PID 200\)가 아니라서\(지금 999\) 닫지 않았다/],
]) {
  test(`start 기록 실패: ${name}이면 끄지 않고 사유를 알린다`, () => {
    const f = startRecordFails(change);
    assert.throws(() => f.run(), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /injected ledger failure/);
      assert.match(error.message, /직접 확인.*kadan wake w/s);
      return true;
    });
    assert.deepEqual(kinds(f), ['stop', 'record', 'create'], '끈 것은 옛 세션 하나뿐이다');
  });
}

test('start 기록 실패: 만든 PID를 모르면 끄지 않는다', () => {
  const f = startRecordFails();
  const create = f.floor.create;
  f.floor.create = o => { create(o); return {}; };
  assert.throws(() => f.run(), /확인하지 못해 닫지 않았다\(만든 pane PID 모름, 지금 200\).*kadan wake w/s);
  assert.deepEqual(kinds(f), ['stop', 'record', 'create']);
});

test('start 기록 실패: 닫기도 실패하면 닫지 못했다고 알리고 원래 원인을 남긴다', () => {
  const f = startRecordFails(g => { g.floor.stop = s => { g.log.push(['stop', s]); throw new Error('stop 실패'); }; });
  assert.throws(() => f.run(), /방금 만든 kadan-w을 닫지 못했다.*injected ledger failure.*직접 확인.*kadan wake w/s);
  assert.deepEqual(kinds(f), ['stop', 'record', 'create', 'stop']);
});

// tmux는 없는 세션의 PID를 물으면 종료 0과 빈 글자를 준다. 빈 값끼리 같은 것은 소유의 근거가 아니다.
test('start 기록 실패: 양의 정수가 아닌 PID는 서로 같아도 소유로 보지 않고 끄지 않는다', () => {
  for (const bad of ['', ' ', '0', 0, '-1', -1, 'abc', '200 ', '1.5']) {
    for (const [created, current] of [[bad, bad], [bad, '200'], ['200', bad]]) {
      const f = startRecordFails(g => { g.floor.pid = () => current; });
      const create = f.floor.create;
      f.floor.create = o => { create(o); return {panePid: created}; };
      const name = JSON.stringify([created, current]);
      assert.throws(() => f.run(), /확인하지 못해 닫지 않았다.*injected ledger failure.*직접 확인.*kadan wake w/s, name);
      assert.deepEqual(kinds(f), ['stop', 'record', 'create'], name);
    }
  }
});

test('start 기록 실패: 유효한 PID는 숫자·문자열, panePid·rottiePid 어느 쪽이든 같으면 닫는다', () => {
  for (const [evidence, current] of [[{panePid: '200'}, 200], [{panePid: 200}, '200'], [{rottiePid: 200}, '200']]) {
    const f = startRecordFails(g => { g.floor.pid = () => current; });
    const create = f.floor.create;
    f.floor.create = o => { create(o); return evidence; };
    assert.throws(() => f.run(), /방금 만든 kadan-w을 닫았다.*kadan wake w/s);
    assert.deepEqual(kinds(f), ['stop', 'record', 'create', 'stop']);
  }
});

test('자유 세션(solo)을 재시작하면 Stop 훅을 붙이지 않고, 프로필은 세션 환경값으로 넘긴다', () => {
  const created = f => f.log.find(([kind]) => kind === 'create')[1];
  const worker = fixture({files: claudeFiles});
  writeClaudeSettings(worker.home);
  worker.run();
  assert.match(created(worker).cmd, /^claude --settings /, '대조: 작업자는 붙는다');
  assert.equal(created(worker).roleProfile, 'worker');
  const solo = fixture({files: claudeFiles, profile: 'solo'});
  writeClaudeSettings(solo.home);
  solo.run();
  assert.equal(created(solo).cmd, `${CLAUDE} --resume ${ID}`);
  assert.equal(created(solo).roleProfile, 'solo');
  assert.equal(solo.entries.at(-1).roleProfile, 'solo');
});

test('Stop 훅 설정은 넘긴 home의 것만 붙인다: 다른 홈에만 있으면 붙이지 않는다', t => {
  const {path: file} = writeClaudeSettings(process.env.KADAN_HOME);
  t.after(() => fs.rmSync(file, {force: true}));
  const cmdOf = f => { f.run(); return f.log.find(([kind]) => kind === 'create')[1].cmd; };
  assert.doesNotMatch(cmdOf(fixture({files: claudeFiles})), /--settings/, '원장 홈의 설정을 붙이지 않는다');
  const own = fixture({files: claudeFiles}), {path: mine} = writeClaudeSettings(own.home);
  assert.ok(cmdOf(own).startsWith(`claude --settings '${mine}' `));
});

// ---- 백그라운드 작업 표시(KDN-TODO-814): 작업자·검수자는 거절, 그 밖은 경고 한 줄. kadan restart 경로에서만 본다 ----
const BG_REFUSAL = '백그라운드 작업이 도는 중: 끝난 뒤 다시 하거나 --force로 끊어라';
const BG_WARNING = '경고: 백그라운드 작업 표시가 있다 — 다시 켜면 그 작업은 끊긴다';
const LINE = '─'.repeat(40);
const claudeWith = (...lines) => ['⏺ 결과를 등록했습니다.', '', ...lines, '', LINE, '❯ ', LINE, '  ~/Dev/example'].join('\n');
const codexWith = (...lines) => ['─ Worked for 17m 42s ─────', '', ...lines, '', '', '›', '', '  gpt-example medium · ~/Dev/example'].join('\n');
const BG_SCREENS = {
  claude: claudeWith('✻ Cooked for 24s · done 7:41 PM · 2 shells still running'),
  codex: codexWith('  2 background terminals running · /ps to view · /stop to close'),
  'codex 머리줄': codexWith('• Waiting for background terminal (5m 12s • esc to interrupt) · 1 background terminal running · /ps to view'),
  'claude 접힘(낱말 중간)': claudeWith('✻ Cooked for 24s · done 7:41 PM · 2 she', 'lls still running'),
  'claude 접힘(들여쓰기)': claudeWith('✻ Cooked for 24s · done 7:41 PM · 2 shells', '  still running'),
  'codex 접힘': codexWith('  2 background terminals running · /ps to view ·', ' /stop to close'),
  'codex 접힘(낱말 중간)': codexWith('  2 background termi', 'nals running · /ps to view · /stop to close'),
  'codex 머리줄 접힘': codexWith('• Waiting for background terminal (5m 12s • esc to', 'interrupt) · 1 background terminal', '  running · /ps to view'),
  // 검수 6f9b9c5d-3: 이어진 줄이 `• `로 시작한다.
  'codex 머리줄 접힘(• 앞에서)': codexWith('• Waiting for background terminal (5m 12s',
    '• esc to interrupt) · 1 background terminal', '  running · /ps to view'),
};
// 표시가 아닌 화면: 답 본문·인용에 같은 글자가 있거나, 표시가 지나간 글이다.
const PLAIN_SCREENS = {
  '표시 없음(claude)': claudeWith('✻ Cooked for 24s · done 7:41 PM'),
  '본문 끝 문장(claude)': claudeWith('⏺ 아까는 2 shells still running 이었고 지금은 끝났습니다.'),
  '본문 뒤 표시 없는 요약(claude)': claudeWith('⏺ 로그: 2 shells still running', '', '✻ Cooked for 24s · done 7:41 PM'),
  '본문 끝 문장(codex)': codexWith('• 로그에 3 background terminals running 이라고 나왔습니다.'),
  '본문 접힌 인용(codex)': codexWith('• 로그에', '  3 background terminals', '  running 이라고 나왔습니다.'),
  // 검수 6f9b9c5d-4: 답 본문은 들여 쓴다. 표시는 줄 첫 칸에서 시작한다.
  '들여쓴 인용 문단(claude)': claudeWith('  ✻ Cooked for 24s · done 7:41 PM · 2 shells still running'),
  '들여쓴 접힌 인용(claude)': claudeWith('  ✻ Cooked for 24s · done 7:41 PM · 2 shells', '  still running'),
  '지나간 머리줄 아래 새 글(codex)': codexWith('• Waiting for background terminal (5m 12s',
    '• esc to interrupt) · 1 background terminal', '  running · /ps to view', '', '• 시험이 모두 끝났습니다.'),
  '지나간 머리줄 아래 esc로 시작한 새 글(codex)': codexWith('• Waiting for background terminal (5m 12s • esc to interrupt)',
    '· 1 background terminal running', '', '• esc to interrupt) 글자를 설명합니다.'),
  '빈 줄로 떨어진 두 글(codex)': codexWith('• 앞 글 (5m 12s', '', '• esc to interrupt) · 1 background terminal running'),
  '글자만 돌려받음': undefined,
};
const seen = (f, screen) => f.setBeforeStop(() => screen);

for (const [name, screen] of Object.entries(BG_SCREENS)) {
  test(`백그라운드 표시 ${name}: 작업자·검수자는 정해진 문구로 거절하고 아무것도 끄지 않는다`, () => {
    for (const profile of ['worker', 'reviewer']) {
      const f = fixture({files: claudeFiles, profile});
      seen(f, screen);
      assert.throws(() => f.run(), error => error.message === BG_REFUSAL && error.code !== STATE_CHANGED_CODE, profile);
      assert.deepEqual([f.log.map(([kind]) => kind), f.entries.length, f.told], [['beforeStop'], 1, []], profile);
    }
  });
  test(`백그라운드 표시 ${name}: 감독·슈퍼감독은 막지 않고 경고 한 줄만 낸다`, () => {
    for (const profile of ['conductor', 'super', null]) { // null: 프로필 없는 옛 시작 기록
      const f = fixture({files: claudeFiles, profile});
      seen(f, screen);
      f.run();
      assert.deepEqual(f.told, [BG_WARNING], String(profile));
      assert.deepEqual(f.log.map(([kind]) => kind), ['beforeStop', 'stop', 'record', 'create', 'record']);
    }
  });
}
test('백그라운드 표시가 아닌 화면은 거절도 경고도 하지 않는다', () => {
  for (const [name, screen] of Object.entries(PLAIN_SCREENS)) for (const profile of ['worker', 'conductor']) {
    const f = fixture({files: claudeFiles, profile});
    seen(f, screen);
    f.run();
    assert.deepEqual([f.told, f.log.filter(([kind]) => kind === 'stop').length], [[], 1], `${name} ${profile}`);
  }
});
test('백그라운드 표시: 이름이 아니라 띄운 start의 프로필로 가른다(start를 다시 친 뒤에도)', () => {
  const f = fixture({files: claudeFiles, role: 'p-감독', profile: 'worker', tmux: 'kadan-p-감독:@3.%3'});
  f.deps.readJson = () => ({sessionId: ID, tmux: 'kadan-p-감독:@3.%3'});
  f.entries.push({...f.entries[0], cmd: undefined, roleProfile: undefined, reused: true});
  f.deps.processTree = () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: CLAUDE}];
  seen(f, BG_SCREENS.claude);
  assert.throws(() => f.run(), error => error.message === BG_REFUSAL);
});
test('백그라운드 표시: --force는 지금처럼 화면을 보지 않고 진행한다', () => {
  const f = fixture({files: claudeFiles});
  seen(f, BG_SCREENS.claude);
  f.run({force: true});
  assert.deepEqual([f.told, f.log.map(([kind]) => kind)], [[], ['stop', 'record', 'create', 'record']]);
});
test('백그라운드 표시: 계정 전환 재시작(kadan claude refresh --yes)은 거절도 경고도 하지 않는다', () => {
  const f = fixture({files: claudeFiles});
  seen(f, BG_SCREENS.claude);
  f.run({accountRefresh: true});
  assert.deepEqual([f.told, f.log.map(([kind]) => kind)], [[], ['beforeStop', 'stop', 'record', 'create', 'record']]);
});
test('백그라운드 표시: 응답 중이면 기존 거절이 먼저다', () => {
  const f = fixture({files: claudeFiles});
  f.setBeforeStop(() => { throw new Error('working: 응답 생성 중'); });
  assert.throws(() => f.run(), /응답 생성 중\(또는 최근 사람 입력\)이라 끄지 않았다/);
});
test('백그라운드 표시: 비서도 막지 않고 경고 한 줄을 낸다', () => {
  const f = secretaryFixture(), told = [];
  f.deps.beforeStop = () => BG_SCREENS.codex;
  f.deps.tell = line => told.push(line);
  restartRole({home: f.home, role: '비서', session: 'kadan-비서', flags: {}, floor: f.floor, settings: null, deps: f.deps});
  assert.deepEqual([told, f.calls[0]], [[BG_WARNING], 'stop']);
});
test('confirmIdleBeforeStop은 판정을 바꾸지 않고 읽은 화면만 돌려준다(백그라운드 표시가 있어도 통과)', async () => {
  const {confirmIdleBeforeStop} = await import('../src/commands/restart.mjs');
  let reads = 0;
  const base = {read: () => { reads++; return BG_SCREENS.claude; }, assertHumanIdle: () => {}};
  assert.equal(confirmIdleBeforeStop('fixture', base), BG_SCREENS.claude);
  assert.equal(reads, 1);
});

// 폭마다 접히는 자리가 달라 한두 폭만 고정하면 놓친다(검수 6f9b9c5d-3). 낱말 단위(이어진 줄 들여쓰기 0·2칸)와 글자 단위로 모두 접어 본다.
function wrapWords(text, width, indent) {
  const lines = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(lines.length ? ' '.repeat(indent) + word : word);
  }
  return lines;
}
const wrapChars = (text, width) => text.match(new RegExp(`.{1,${width}}`, 'gu'));
test('백그라운드 표시: 폭 24~100칸 어디서 접혀도 읽고, 그 아래 새 글이 오면 지나간 글로 본다', async () => {
  const {hasBackgroundMarker} = await import('../src/watch-status-line.mjs');
  const header = '• Waiting for background terminal (5m 12s • esc to interrupt)'
    + ' · 1 background terminal running · /ps to view';
  const claude = '✻ Cooked for 24s · done 7:41 PM · 2 shells still running';
  const missed = [], stale = [];
  for (let width = 24; width <= 100; width++) {
    for (const [how, wrap] of [['낱말', t => wrapWords(t, width, 0)], ['들여쓰기', t => wrapWords(t, width, 2)],
      ['글자', t => wrapChars(t, width)]]) {
      if (!hasBackgroundMarker(codexWith(...wrap(header)))) missed.push(`codex ${how} ${width}`);
      if (!hasBackgroundMarker(claudeWith(...wrap(claude)))) missed.push(`claude ${how} ${width}`);
      if (hasBackgroundMarker(codexWith(...wrap(header), '', '• 끝났습니다.'))) stale.push(`codex ${how} ${width}`);
    }
  }
  assert.deepEqual([missed, stale], [[], []]);
});

test('TODO-047: 대화 폴더를 읽을 권한이 없으면 끄지 않고, 아직 저장 안 됨이 아니라 확인할 수 없다고 거절한다', t => {
  const f = fixture({files: claudeFiles});
  const project = path.join(f.homeDir, '.claude/projects/-x');
  if (!chmodDenies(project)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  try {
    fs.chmodSync(project, 0);
    assert.throws(() => f.run(), /대화 폴더를 읽지 못해 확인할 수 없다 — 기존 세션을 끄지 않는다/);
  } finally { fs.chmodSync(project, 0o700); }
  assert.deepEqual(f.log, []);
  assert.equal(f.entries.length, 1);
});

// ── KDN-TODO-462(2): 자기 자신인지는 KADAN_ROLE이 아니라 이 프로세스가 그 세션 안에서 도는지로 정한다.
test('KDN-TODO-462 restart 자기 자신 거절: 실제 세션으로 판단하고 KADAN_ROLE만 같거나 다른 것은 보지 않는다', () => {
  const inside = () => new Map([[process.pid, {ppid: 150}], [150, {ppid: 100}], [100, {ppid: 1}]]);
  const outside = () => new Map([[process.pid, {ppid: 90}], [90, {ppid: 1}], [100, {ppid: 1}]]);
  const saved = process.env.KADAN_ROLE;
  const run = (env, readTable) => {
    const f = fixture({files: claudeFiles}); f.deps.readTable = readTable;
    if (env === undefined) delete process.env.KADAN_ROLE; else process.env.KADAN_ROLE = env;
    try { f.run(); return {f, error: null}; } catch (error) { return {f, error: error.message}; }
    finally { if (saved === undefined) delete process.env.KADAN_ROLE; else process.env.KADAN_ROLE = saved; }
  };
  for (const env of ['w', 'other', undefined]) {
    const {f, error} = run(env, inside);
    assert.match(error ?? '(거절 없음)', /자기 자신은 restart할 수 없다/, `세션 안 · KADAN_ROLE=${env}`);
    assert.deepEqual(f.log, [], '아무것도 끄지 않는다');
  }
  const sameName = run('w', outside);
  assert.equal(sameName.error, null, '환경변수만 같고 다른 세션이면 막지 않는다');
  assert.equal(sameName.f.entries.at(-1).kind, 'start');
  const blind = run('other', () => null);
  assert.match(blind.error ?? '(거절 없음)', /프로세스 목록을 읽지 못해/);
  assert.deepEqual(blind.f.log, [], '판단할 수 없으면 끄기 전에 멈춘다');
});
