// 자유 세션(solo) PR 5 2라운드: 1라운드 독립 검수 지적의 회귀 시험.
// 보관한 일괄 우편이 같은 이름의 새 대화로 넘어가지 않는가(메모리 계산·저장된 보기·감시 알림 세 길), herdr 바닥의 고정 PID 대조,
// 스냅샷의 내 줄 번호 관리(DB 교체·종류 제한·커밋 뒤 등록), 미리보기(--dry-run)가 아무것도 쓰지 않는가, 창 안내가 새지 않는가.
// 격리 홈과 가짜 바닥·가짜 RPC만 쓴다(tmux·herdr 서버·운영 홈 접촉 없음).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cmdSoloMail} from '../src/solo-mail.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createSendSnapshot} from '../src/send-snapshot.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {MailWatch} from '../src/watch-mail.mjs';
import {makeHerdrFloor} from '../src/floor-herdr.mjs';
import {mailReminderCandidates, withMailboxView} from '../src/mail-view.mjs';
import {setWindowSetting} from '../src/window-setting.mjs';

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ksmail-${name}-`)));
const role = 'proj-solo-1', session = `kadan-${role}`;
const hold = () => { throw Object.assign(new Error('전송 보류: 사람이 이 창에서 최근 입력함'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent'}); };

// 자유 세션 하나(PID 123)가 살아 있는 격리 홈. cwd는 git 밖 폴더라 저장소 경계는 그 폴더의 실제 경로다.
function fixture() {
  const home = tmp('home'), cwd = tmp('repo');
  const add = entry => appendLedger(entry, home), read = () => readLedger(home);
  const start = (extra = {}) => add({kind: 'start', floor: 'fake', role, session, panePid: '123', roleProfile: 'solo', cmd: 'fake-ai',
    cwd, ...extra});
  const stop = () => add({kind: 'stop', role, session});
  const floor = {name: 'fake', alive: () => true, pid: () => '123', send: () => ({keyDelivery: 'sent', inputAcceptance: 'unknown'})};
  const run = (flags = {}, deps = {}) => cmdSoloMail(['공지 본문'], flags, {floor, home, cwd, conflict: () => null, out: () => {},
    env: {KADAN_ROLE: 'proj-solo-9'}, ...deps});
  const sends = () => read().filter(e => e.kind === 'send');
  return {home, cwd, add, read, start, stop, floor, run, sends};
}

// 받는 쪽이 보는 세 길: 메모리 계산(받은 편지), 저장된 보기(감시기·대시보드가 읽는 알림 후보), 감시기의 실제 알림.
function seen(f, pid) {
  const box = new Mailbox(f.home, role), alerts = [];
  const current = box.list({unread: true}).length, previous = box.list({previousGenerations: true}).length;
  const candidates = withMailboxView(f.home, store => mailReminderCandidates(store)).length;
  const watch = new MailWatch({record: f.add, send: (name, text, to) => alerts.push([name, to])});
  try {
    watch.tick({entries: f.read(), cards: [], works: [], now: Date.now() + 600000,
      floor: {list: () => [{session, pid, alive: true}]}, readEntries: f.read, readCards: () => [], readWorks: () => []});
  } finally { watch.close(); }
  return {current, previous, candidates, alerts: alerts.length};
}
const storeBatch = f => {
  f.floor.send = hold;
  const r = f.run();
  assert.equal(r.results[0].outcome, 'stored');
  return r;
};

test('보관한 일괄 우편: 같은 이름으로 새 대화가 뜨면(다른 폴더 포함) 현재 미확인·알림 후보·감시 알림이 모두 0건이다', () => {
  const f = fixture();
  f.start();
  const r = storeBatch(f), row = f.sends()[0];
  assert.deepEqual([row.transport, row.batchId, row.targetStartDigest], ['mailbox', r.batchId, r.recipients[0].startDigest]);
  f.stop();
  f.start({panePid: '456', conversationMode: 'new', cwd: tmp('other-repo')});
  assert.deepEqual(seen(f, '456'), {current: 0, previous: 1, candidates: 0, alerts: 0});
});

test('보관한 일괄 우편: 그때의 세션이 그대로면 현재 미확인이고 감시기가 알린다', () => {
  const f = fixture();
  f.start();
  storeBatch(f);
  assert.deepEqual(seen(f, '123'), {current: 1, previous: 0, candidates: 1, alerts: 1});
});

test('보관한 일괄 우편: 같은 대화를 이어 연 세션(이어 열기)은 새 대화가 아니라 그대로 받는다', () => {
  const f = fixture();
  f.start();
  storeBatch(f);
  f.stop();
  f.start({panePid: '456', conversationMode: 'resume'});
  assert.deepEqual(seen(f, '456'), {current: 1, previous: 0, candidates: 1, alerts: 1});
});

test('단건 보관 우편 불변: 한 번도 못 넣은 단건 우편은 예전처럼 새 대화가 이어받는다(지문 칸 없음)', () => {
  const f = fixture();
  f.start();
  new Mailbox(f.home, role).send({by: 'proj-solo-9', message: '단건 본문', category: 'report'});
  const row = f.sends()[0];
  assert.deepEqual([Object.hasOwn(row, 'batchId'), Object.hasOwn(row, 'targetStartDigest')], [false, false]);
  f.stop();
  f.start({panePid: '456', conversationMode: 'new', cwd: tmp('other-repo')});
  assert.deepEqual(seen(f, '456'), {current: 1, previous: 0, candidates: 1, alerts: 1});
});

test('herdr 바닥: 고정한 PID를 읽은 직후 같은 이름으로 새 창이 뜨면 본문을 보내지 않는다(전송 0 · 보관 0 · 대상 바뀜)', () => {
  // switchAt번째 PID 응답 직후 교대한다. 0: 교대 없음, 1: 목록을 뽑을 때, 2: 보내기 직전 확인 뒤(바닥이 주소를 새로 읽는 틈).
  for (const [switchAt, prompts, outcome] of [[0, ['p123'], 'delivered'], [1, [], 'changed'], [2, [], 'changed']]) {
    const f = fixture(), socket = path.join(f.home, 'fake.sock'), prompted = [];
    let live = 123, reads = 0;
    const launch = pid => f.start({floor: 'herdr', panePid: String(pid), herdrWorkspaceId: `ws${pid}`, herdrTerminalId: `term${pid}`,
      herdrPaneId: `p${pid}`, herdrSocket: socket, harness: 'codex', model: 'fixture-model', cmd: 'codex --model fixture-model'});
    launch(123);
    const floor = makeHerdrFloor({env: {KADAN_HOME: f.home, KADAN_HERDR_SOCKET: socket}, entries: f.read,
      rpc: (_, method, params) => {
        if (method === 'session.snapshot') {
          return {snapshot: {panes: [{pane_id: `p${live}`, terminal_id: `term${live}`, workspace_id: `ws${live}`}]}};
        }
        if (method === 'pane.process_info') {
          const pid = live;
          if (++reads === switchAt) { f.stop(); live = 456; launch(live); }
          return {process_info: {shell_pid: pid, foreground_processes: [{pid, argv: ['codex', '--model', 'fixture-model']}]}};
        }
        if (method === 'agent.get') return {agent: {terminal_id: `term${live}`, agent_status: 'idle'}};
        if (method === 'pane.read') return {read: {text: 'ready', revision: 1, truncated: false}};
        if (method === 'agent.prompt') { prompted.push(params.target); return {type: 'ok'}; }
        throw new Error(method);
      }});
    const r = f.run({}, {floor});
    assert.deepEqual([prompted, r.results[0].outcome], [prompts, outcome], `switchAt=${switchAt}`);
    assert.equal(f.sends().length, outcome === 'delivered' ? 1 : 0, `switchAt=${switchAt}`);
  }
});

const mailRow = (home, by) => appendLedger({kind: 'send', mailId: randomUUID(), role: 'a', session: 'kadan-a', by, floor: 'fake'}, home);
const twoStarts = home => {
  for (const name of ['a', 'b']) appendLedger({kind: 'start', role: name, session: `kadan-${name}`, panePid: '1', cmd: 'x'}, home);
};

test('스냅샷: DB가 바뀌면 내 줄 번호를 버려, 새 DB의 같은 번호에 앉은 남의 종료 줄을 건너뛰지 않는다', () => {
  const home = tmp('home'), ownRows = new Set();
  twoStarts(home);
  const snapshot = createSendSnapshot(home, {ownRows});
  assert.equal(snapshot.entries.length, 2);
  snapshot.own(() => mailRow(home, '나'));
  assert.deepEqual([...ownRows], [3]);
  // DB 교체(복원): 저장 파일과 저장 표지를 치우고 같은 자리에 새로 만든다. 번호는 1부터 다시 붙는다.
  const parked = tmp('parked');
  for (const name of fs.readdirSync(home).filter(n => n.startsWith('kadan.sqlite') || n === 'storage.json')) {
    fs.renameSync(path.join(home, name), path.join(parked, name));
  }
  twoStarts(home);
  assert.equal(snapshot.refresh(), null);
  assert.equal(ownRows.size, 0);
  assert.equal(snapshot.entries.length, 2);
  appendLedger({kind: 'stop', role: 'b', session: 'kadan-b'}, home);
  snapshot.refresh();
  assert.deepEqual(snapshot.entries.map(e => e.kind), ['start', 'start', 'stop']);
});

test('스냅샷: 내 줄 번호에 우편이 아닌 줄이 있으면 내 줄로 치지 않고 다시 읽는다', () => {
  const home = tmp('home'), ownRows = new Set();
  twoStarts(home);
  const snapshot = createSendSnapshot(home, {ownRows});
  assert.equal(snapshot.entries.length, 2);
  appendLedger({kind: 'stop', role: 'b', session: 'kadan-b'}, home);
  ownRows.add(3);
  assert.equal(snapshot.refresh(), null);
  assert.equal(ownRows.size, 0);
  assert.equal(snapshot.entries.at(-1).kind, 'stop');
});

test('스냅샷: 쓰기 묶음이 커밋에서 실패하면 그 번호를 내 줄로 적지 않는다', () => {
  const home = tmp('home'), ownRows = new Set();
  twoStarts(home);
  const failing = createSendSnapshot(home, {ownRows, transaction: (_, run) => { run(); throw new Error('커밋 실패'); }});
  assert.equal(failing.entries.length, 2);
  assert.throws(() => failing.own(() => mailRow(home, '나')), /커밋 실패/);
  assert.equal(ownRows.size, 0);
  // 번호를 적지 않았으므로 다음 확인은 그 줄을 남의 줄처럼 보고 전체를 다시 읽는다.
  assert.equal(failing.refresh(), null);
});

const kadan = (args, {home = tmp('clihome'), env = {}} = {}) => {
  const full = {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_ROTTIE_AUTO_ATTACH: 'off', ...env};
  for (const name of ['TMUX', 'TMUX_PANE', 'KADAN_ROLE', 'KADAN_ROLE_PROFILE']) delete full[name];
  const r = spawnSync(process.execPath, [cliPath, ...args], {env: full, cwd: tmp('clicwd'), encoding: 'utf8', timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe']});
  return {status: r.status, out: r.stdout, err: r.stderr, home};
};

test('실제 CLI: solo mail --dry-run은 빈 홈에 파일을 하나도 만들지 않고, 저장 전환 중인 홈에서도 미리보기를 낸다', () => {
  const empty = kadan(['solo', 'mail', '--dry-run', '--all', '미리보기']);
  assert.equal(empty.status, 1, empty.err);
  assert.match(empty.out, /받는 자유 세션 0명 \(이 기계 전체\)/);
  assert.deepEqual(fs.readdirSync(empty.home), []);

  const paused = tmp('paused');
  fs.writeFileSync(path.join(paused, 'storage-paused.json'), '{}');
  const preview = kadan(['solo', 'mail', '--dry-run', '--all', '미리보기'], {home: paused});
  assert.equal(preview.status, 1, preview.err);
  assert.match(preview.out, /받는 자유 세션 0명 \(이 기계 전체\)/);
  assert.doesNotMatch(preview.err, /저장 전환 중/);
  assert.deepEqual(fs.readdirSync(paused), ['storage-paused.json']);
  // 실제로 보내는 호출은 예전처럼 쓰기 검사에서 멈춘다.
  const real = kadan(['solo', 'mail', '--all', '본문'], {home: paused});
  assert.match(real.err, /저장 전환 중/);
});

test('실제 CLI: 창을 열지 않는 solo mail은 창 설정 안내를 내지 않는다(창을 여는 명령은 그대로 낸다)', () => {
  const home = tmp('winhome'), socket = path.basename(home);
  setWindowSetting(home, {window: 'rottie', rottieBin: '/nonexistent/rottie', env: {}});
  const env = {KADAN_SOCKET: socket, KADAN_PANE_SOCKET: socket};
  const notice = /물려받은 KADAN_WINDOW=none 대신 기계 설정/;
  const mail = kadan(['solo', 'mail', '--dry-run', '--all', '본문'], {home, env});
  assert.equal(mail.status, 1, mail.err);
  assert.doesNotMatch(mail.err, notice);
  assert.match(mail.err, /받는 자유 세션이 없다/);
  const attach = kadan(['attach', '없는-역할'], {home, env});
  assert.match(attach.err, notice);
});

// 3라운드(da25321e-1): 같은 이름으로 명시적으로 다른 대화를 재개한 경우. 보관 직후 저장된 보기를 한 번 읽어 둔다.
const resumeAfterStore = second => {
  const f = fixture();
  f.start({cmd: 'claude --resume conv-a'});
  storeBatch(f);
  assert.equal(withMailboxView(f.home, store => mailReminderCandidates(store)).length, 1);
  f.stop();
  f.start({panePid: '456', cwd: tmp('other-repo'), ...second});
  return seen(f, '456');
};

test('보관한 일괄 우편: 다른 대화 번호로 재개한 세션(다른 폴더, 이어받기 없음)은 현재 미확인·알림 후보·감시 알림이 모두 0건이다', () => {
  assert.deepEqual(resumeAfterStore({cmd: 'claude --resume conv-b'}), {current: 0, previous: 1, candidates: 0, alerts: 0});
  assert.deepEqual(resumeAfterStore({cmd: 'codex resume conv-a'}), {current: 0, previous: 1, candidates: 0, alerts: 0}, '다른 실행기');
});

test('보관한 일괄 우편: 같은 대화 번호로 재개했거나 명시적으로 이어받은 세션은 그대로 받는다', () => {
  const kept = {current: 1, previous: 0, candidates: 1, alerts: 1};
  assert.deepEqual(resumeAfterStore({cmd: 'claude --resume conv-a'}), kept);
  assert.deepEqual(resumeAfterStore({cmd: 'claude --resume conv-b', inheritMail: true}), kept, '--inherit-mail');
  assert.deepEqual(resumeAfterStore({cmd: 'claude --resume conv-b', restartOf: 'x'}), kept, 'restartOf');
});

// 4라운드(0b2a3d73-1·2): kadan start가 남기는 기록용 harness 칸(env 앞붙임이면 'env')이 있어도 실행기는 명령에서 읽는다.
test('보관한 일괄 우편: 실행기를 env로 감싸거나 같은 PID로 다시 붙었어도 다른 실행기 재개는 0건, 같은 실행기 재개는 그대로 받는다', () => {
  const none = {current: 0, previous: 1, candidates: 0, alerts: 0}, kept = {current: 1, previous: 0, candidates: 1, alerts: 1};
  const wrapped = (first, second) => {
    const f = fixture();
    f.start(first);
    storeBatch(f);
    f.stop();
    f.start({panePid: '456', cwd: tmp('other-repo'), ...second});
    return seen(f, '456');
  };
  const envCodex = {cmd: 'env FOO=1 codex resume conv-a', harness: 'env'};
  assert.deepEqual(wrapped(envCodex, {cmd: 'env FOO=1 claude --resume conv-a', harness: 'env'}), none, 'env 교차');
  assert.deepEqual(wrapped({cmd: 'codex resume conv-a', harness: 'codex'}, envCodex), kept, 'env 추가');
  // 새 대화(codex) → 보관 → 같은 PID로 다시 붙기(명령 없음) → 끌 때 대화 번호를 찾음 → 다른 실행기가 그 번호로 재개.
  const reused = second => {
    const f = fixture();
    f.start({cmd: 'codex --model x', harness: 'codex'});
    storeBatch(f);
    f.start({cmd: undefined});
    assert.equal(withMailboxView(f.home, store => mailReminderCandidates(store)).length, 1);
    f.add({kind: 'stop', role, session, conversation: 'conv-a'});
    f.start({panePid: '456', cwd: tmp('other-repo'), ...second});
    return seen(f, '456');
  };
  assert.deepEqual(reused({cmd: 'claude --resume conv-a', harness: 'claude'}), none, '다시 붙은 뒤 다른 실행기');
  assert.deepEqual(reused({cmd: 'codex resume conv-a', harness: 'codex'}), kept, '다시 붙은 뒤 같은 실행기');
});
