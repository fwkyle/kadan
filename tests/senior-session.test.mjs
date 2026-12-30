import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ASK_LINE, SENIOR_KEPT, SESSION_ENTRY, SESSION_TIMING, askSeat, cleanupSeniorSessions, codexArgv, confirmOwn, keepSeat, killOwn, listSeniorSessions,
  markKept, openSeats, passGate, readRecord, readSeniorMode, readSubmitted, sendLine, seniorSessionStates, seniorSocket, seniorTmux, submittedTabCheck} from '../src/senior-session.mjs';
import {markerOf, markerParts} from '../src/senior-screen.mjs';

// 시니어 대화형 세션(2026-11-17 설계): 진짜 codex 없이 가짜 대화형 화면(tests/helpers/fake-codex-tui.mjs)을 격리 소켓에 띄운다.
// 모델·네트워크·운영 tmux·로티는 쓰지 않는다. MCP 이름은 모두 가짜다.
const FAKE = fileURLToPath(new URL('./helpers/fake-codex-tui.mjs', import.meta.url));
const REAL_TMUX = spawnSync('which', ['tmux'], {encoding: 'utf8'}).stdout.trim();
const skip = !REAL_TMUX;
// 여유는 넉넉히 둔다: CI는 시험 파일을 병렬로 돌려 가짜 화면이 늦게 그릴 수 있다. 기다리는 값은 정상 경로의 시간을 늘리지 않는다.
const TIMING = {...SESSION_TIMING, pollMs: 100, settleMs: 50, startupMs: 30_000, submitGraceMs: 4000, keyGapS: '0.3'};
const TOKEN = '0a1b2c3d';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let seq = 0;
// 시험 정리: 호출이 끝난 것으로 적고(남김 표시) 정리 명령과 같은 확인(killOwn)으로 끈다. 제품은 끝난 세션을 끄지 않고 남긴다.
const closeSeat = (seat, deps) => { keepSeat(seat, {run: deps.run, reason: 'test'}); return killOwn(seat.dir, {run: deps.run, reason: 'test'}); };
const KEY_COMMAND = /\b(send-keys|paste-buffer|load-buffer|set-buffer)\b/u;
const tmuxCalls = s => fs.readFileSync(s.tmuxLog, 'utf8').split('\n').filter(Boolean);

// 시험마다 자기 홈·자기 소켓·가짜 codex·tmux 기록 틀을 갖는다. 부르는 쪽 환경에는 일부러 역할·바깥 tmux 값을 넣어 둔다(새지 않아야 한다).
function setup(t, plan = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kss-')));
  const bin = path.join(home, 'bin'), log = path.join(home, 'fake-log');
  fs.mkdirSync(bin); fs.mkdirSync(log);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`, {mode: 0o755});
  // 모든 tmux 호출을 적는 틀: 기본 소켓 호출이 섞이지 않았는지 본다.
  const tmuxLog = path.join(home, 'tmux-calls.log');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\nexec '${REAL_TMUX}' "$@"\n`, {mode: 0o755});
  const planFile = path.join(home, 'plan.json');
  const setPlan = value => fs.writeFileSync(planFile, JSON.stringify({log, default: {}, models: {}, ...value}));
  setPlan(plan);
  const env = {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: `ks${process.pid}x${++seq}`,
    FAKE_CODEX_PLAN: planFile, KADAN_ROLE: 'qa-슈퍼감독', TMUX: '/tmp/outer-tmux,1,0', TMUX_PANE: '%9'};
  const run = seniorTmux({socket: seniorSocket(env, home), home, env});
  t.after(() => {
    process.stderr.write(`격리 소켓 kill-server: -L ${run.socket}\n`);
    run.try(['kill-server']);
  });
  let last = [];
  const open = (count = 1, more = {}) => {
    const askId = randomUUID();
    const calls = last = Array.from({length: count}, (_, index) => {
      const dir = path.join(home, 'advice', askId, `${index + 1}-codex-m${index + 1}`);
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(path.join(dir, 'input.txt'), `질문\n끝 표지 조각: ${markerParts(TOKEN).map(part => JSON.stringify(part)).join(' ')}\n`);
      return {dir, model: `m${index + 1}`, effort: 'low', token: TOKEN, timing: TIMING};
    });
    return openSeats({home, run, askId, calls, deadlineAt: Date.now() + 30_000, ...more});
  };
  const deps = {run, home, timing: TIMING};
  const fakeLog = (model, kind) => {
    try { return fs.readFileSync(path.join(log, `${model}.${kind}`), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch { return []; }
  };
  // 붙여넣기 구간 밖에서 받은 Enter 수와 Esc 수.
  const keys = model => {
    const raw = fakeLog(model, 'keys').join('').replace(/\x1b\[200~[\s\S]*?\x1b\[201~/gu, '');
    return {enter: raw.split('\r').length - 1, esc: fakeLog(model, 'esc').length, any: fakeLog(model, 'keys').length,
      submitted: fakeLog(model, 'submitted'), overlayEnter: fakeLog(model, 'overlay-enter').length};
  };
  const sessions = () => listSeniorSessions(run).map(row => row.name);
  return {home, env, run, log, setPlan, open, deps, keys, sessions, tmuxLog, lastDir: () => last[0].dir,
    envDump: model => JSON.parse(fs.readFileSync(path.join(log, `${model}.env.json`), 'utf8'))};
}

test('senior-mode: 파일이 없으면 대화형, 한 줄 값만 받고 다른 값은 거절한다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ksm-'));
  assert.equal(readSeniorMode(home), 'interactive');
  for (const [text, want] of [['interactive\n', 'interactive'], ['headless', 'headless'], ['  interactive  \n', 'interactive']]) {
    fs.writeFileSync(path.join(home, 'senior-mode'), text);
    assert.equal(readSeniorMode(home), want);
  }
  for (const text of ['', 'Interactive', 'interactive\nheadless', 'tui', 'on']) {
    fs.writeFileSync(path.join(home, 'senior-mode'), text);
    assert.throws(() => readSeniorMode(home), /senior-mode 값 오류/);
  }
});

test('소켓: 격리 소켓이면 -senior를 붙이고, 기본 아닌 홈이 운영 시니어 소켓에 닿으면 거절한다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kso-'));
  assert.equal(seniorSocket({KADAN_SOCKET: 'kadan-test-1'}, home), 'kadan-test-1-senior');
  assert.throws(() => seniorSocket({}, home), /KADAN_LIVE_FLOOR_DENIED/);
  assert.throws(() => seniorSocket({KADAN_SOCKET: 'kadan'}, home), /KADAN_LIVE_FLOOR_DENIED/);
  assert.throws(() => seniorTmux({socket: 'kadan-senior', home, env: {}}), /KADAN_LIVE_FLOOR_DENIED/);
  assert.throws(() => seniorTmux({socket: 'bad name', home, env: {}}), /형식 오류/);
});

test('실행 꼴은 고정이다: 작업 폴더·샌드박스·승인·업데이트 확인 끄기를 반드시 주고 모델·강도 형식을 본다', () => {
  assert.deepEqual(codexArgv({out: '/x/out', model: 'gpt-fake', effort: 'low'}), ['codex', '--no-alt-screen', '-C', '/x/out',
    '-s', 'workspace-write', '-a', 'never', '--model', 'gpt-fake', '-c', 'model_reasoning_effort="low"',
    '-c', 'check_for_update_on_startup=false', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.writable_roots=[]']);
  assert.throws(() => codexArgv({out: '/x', model: "m'; rm", effort: 'low'}), /모델 형식/);
  assert.throws(() => codexArgv({out: '/x', model: 'm', effort: 'lo w'}), /강도 형식/);
});

test('정상: 관문을 지나 한 줄을 넣고 일하는 표시 뒤 빈 입력칸에서 표지 뗀 답을 ok로 받는다. 키는 질문 한 줄의 붙여넣기+Enter 한 번뿐이고 환경은 새지 않는다', {skip}, async t => {
  const s = setup(t);
  const [seat] = s.open();
  // 기록·세션 옵션은 codex가 뜨기 전에 끝나 있다(문 파일이 없어 가짜 codex는 아직 안 떴다).
  assert.equal(fs.existsSync(path.join(s.log, 'm1.env.json')), false);
  assert.deepEqual(confirmOwn(readRecord(seat.dir), s.run), {own: true});
  assert.match(seat.session, /^senior-[0-9a-f]{8}-1$/);
  assert.deepEqual(await passGate(seat, s.deps), {ok: true});
  const outcome = await askSeat(seat, s.deps);
  assert.deepEqual(outcome, {reason: 'ok', answer: '결론: 가짜 답이다\n근거: input.txt를 읽었다'});
  assert.ok(!outcome.answer.includes(markerOf(TOKEN)));
  const k = s.keys('m1');
  assert.deepEqual(k.submitted, [ASK_LINE], '/mcp는 넣지 않는다');
  assert.equal(k.enter, 1); assert.equal(k.esc, 0); assert.equal(k.overlayEnter, 0);
  // 환경 변수 덤프: 부른 쪽의 역할·바깥 tmux 값이 codex에 없다. KADAN_HOME은 남는다. pane PID는 대기 셸에서 그대로 이어졌다.
  const dump = s.envDump('m1');
  assert.deepEqual([dump.KADAN_ROLE, dump.TMUX, dump.TMUX_PANE], [null, null, null]);
  assert.equal(dump.KADAN_HOME, s.home);
  assert.equal(String(dump.pid), String(seat.panePid));
  assert.equal(dump.cwd, fs.realpathSync(seat.out));
  assert.deepEqual(dump.argv, codexArgv({out: fs.realpathSync(seat.out), model: 'm1', effort: 'low'}).slice(1));
  // 호출이 끝나도 세션은 끄지 않는다(2026-11-19 [kyle]): 끝 화면을 남기고 기록에 끝남·남긴 시각만 적는다. 그 뒤 키는 0회다.
  const before = tmuxCalls(s).length, typed = s.keys('m1').any;
  assert.deepEqual(keepSeat(seat, {...s.deps, reason: 'ok'}), {kept: true});
  assert.deepEqual(s.sessions(), [seat.session]);
  assert.deepEqual(confirmOwn(readRecord(seat.dir), s.run), {own: true}, '남긴 세션은 그 프로세스 그대로다');
  assert.match(fs.readFileSync(path.join(seat.dir, 'screen-final.txt'), 'utf8'), /• 끝/);
  const kept = readRecord(seat.dir);
  assert.ok(kept.endedAt && kept.keptAt); assert.equal(kept.endReason, 'ok');
  assert.deepEqual(tmuxCalls(s).slice(before).filter(line => KEY_COMMAND.test(line)), [], '남기는 길은 키 명령 0회');
  assert.equal(s.keys('m1').any, typed, '남긴 세션의 화면이 받은 입력이 늘지 않았다');
  // 먼저 적힌 끝난 이유·시각은 뒤에 온 표시가 덮어쓰지 않는다(감싼 프로세스가 적은 값을 부른 쪽이 지킨다).
  assert.equal(markKept(seat.dir, 'closed'), true);
  assert.deepEqual([readRecord(seat.dir).endReason, readRecord(seat.dir).keptAt], ['ok', kept.keptAt]);
  assert.equal(killOwn(seat.dir, {run: s.run, reason: 'cleanup'}).killed, true);
  assert.deepEqual(s.sessions(), []);
  assert.deepEqual([readRecord(seat.dir).endReason, readRecord(seat.dir).closeReason], ['ok', 'cleanup'], '끈 까닭은 끝난 이유와 따로 남는다');
  // 기본 소켓 호출 0회: 이 길의 모든 tmux 호출은 자기 전용 소켓이다.
  const calls = tmuxCalls(s);
  assert.ok(calls.length > 10);
  assert.deepEqual(calls.filter(line => !line.startsWith(`-u -L ${s.run.socket} -f `)), []);
  assert.deepEqual(calls.filter(line => /\brun-shell\b/u.test(line)), [], '예약 종료를 걸지 않는다');
});

test('질문을 제출한 뒤 읽기 전용 탭 같은 작은 클라이언트가 붙어도 세션 크기는 그대로이고, 붙은 뒤에는 키를 하나도 보내지 않으며 답이 끝까지 온다(tmux 3.8 대응)', {skip}, async t => {
  const s = setup(t);
  const [seat] = s.open();
  const size = () => s.run(['display-message', '-p', '-t', `=${seat.session}:`, '#{window_width}x#{window_height}']).trim();
  assert.equal(size(), '150x50');
  const outer = `${s.run.socket}-view`;
  const outerEnv = {...process.env}; delete outerEnv.TMUX; delete outerEnv.TMUX_PANE;
  t.after(() => {
    process.stderr.write(`격리 소켓 kill-server: -L ${outer}\n`);
    spawnSync(REAL_TMUX, ['-L', outer, 'kill-server'], {env: outerEnv});
  });
  assert.deepEqual(await passGate(seat, s.deps), {ok: true});
  // 로티 탭을 흉내 낸다: 60x20 PTY(바깥 격리 tmux)에서 `attach -r`를 도는 클라이언트. 로티·운영 tmux·진짜 codex는 쓰지 않는다.
  // 질문이 제출됐다는 알림(onSubmitted)을 받은 순간에만 붙인다 — 제품(kadan senior)이 탭을 여는 시점과 같다.
  let viewStatus = null;
  const onSubmitted = () => {
    fs.appendFileSync(s.tmuxLog, '# TAB-ATTACHED\n'); // 이 줄 뒤의 tmux 호출만 '탭이 붙은 뒤'다
    viewStatus = spawnSync(REAL_TMUX, ['-L', outer, '-f', '/dev/null', 'new-session', '-d', '-s', 'view', '-x', '60', '-y', '20',
      `${REAL_TMUX} -L ${s.run.socket} attach -r -t '=${seat.session}'`], {env: outerEnv, encoding: 'utf8'});
  };
  const outcome = await askSeat(seat, {...s.deps, onSubmitted});
  const why = () => JSON.stringify({outcome, keys: s.keys('m1'), size: size(), screen: s.run.try(['capture-pane', '-p', '-t', `=${seat.session}:`]).stdout});
  assert.equal(viewStatus?.status, 0, viewStatus?.stderr);
  assert.deepEqual([outcome.reason, outcome.detail], ['ok', undefined], why());
  assert.deepEqual(s.keys('m1').submitted, [ASK_LINE]);
  assert.equal(s.keys('m1').enter, 1);
  // 읽기 전용 클라이언트가 실제로 붙었다(답을 기다리는 동안 붙어 있었다).
  let attached = false;
  for (let i = 0; i < 100 && !attached; i++) {
    attached = s.run.try(['list-clients', '-t', `=${seat.session}:`, '-F', '#{client_readonly}']).stdout.includes('1');
    if (!attached) await sleep(50);
  }
  assert.ok(attached, `읽기 전용 클라이언트가 붙지 않았다 ${why()}`);
  assert.equal(size(), '150x50', '붙은 작은 클라이언트가 창 크기를 바꾸면 안 된다');
  // 탭이 붙은 뒤에는 이 세션에 키(send-keys·붙여넣기)를 보내지 않는다. 끝 판정 대기·끄기는 읽기·종료 명령뿐이다.
  const calls = fs.readFileSync(s.tmuxLog, 'utf8').split('\n').filter(Boolean);
  const mark = calls.indexOf('# TAB-ATTACHED');
  assert.ok(mark > 0, '붙인 시점 표시가 있다');
  assert.ok(calls.slice(0, mark).some(line => / send-keys .*Enter$/u.test(line)), '탭이 붙기 전에 Enter가 나갔다');
  const afterTab = calls.slice(mark + 1);
  assert.ok(afterTab.length > 0);
  assert.deepEqual(afterTab.filter(line => /\b(send-keys|paste-buffer|load-buffer)\b/u.test(line)), [], '탭이 붙은 뒤 키 명령 0회');
  closeSeat(seat, s.deps);
  assert.deepEqual(s.sessions(), []);
});

test('제출 표지: 일반 파일이고 이번 호출·이번 자리의 값이 맞을 때만 믿는다 — 깨진 글·폴더·링크·다른 호출·다른 자리의 표지는 거절하고, 끝난 세션이면 탭을 열지 않는다', {skip}, async t => {
  const s = setup(t);
  const [seat, other] = s.open(2);
  const file = path.join(seat.dir, 'submitted.json');
  const own = {askId: seat.askId, session: seat.session, panePid: seat.panePid, dir: seat.dir, at: 'x'};
  const put = value => { fs.rmSync(file, {recursive: true, force: true}); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  assert.deepEqual(readSubmitted(seat.dir, seat), {ok: false, why: 'absent'});
  put(own);
  assert.deepEqual(readSubmitted(seat.dir, seat), {ok: true});
  // 같은 이름에 둔 거짓 표지: 모두 거절한다(탭 판정은 표지가 맞을 때만 ok다).
  put('{"askId": '); assert.equal(readSubmitted(seat.dir, seat).why, 'bad-json');
  put('[1]'); assert.equal(readSubmitted(seat.dir, seat).why, 'bad-shape');
  put('x'.repeat(5000)); assert.equal(readSubmitted(seat.dir, seat).why, 'too-big');
  fs.rmSync(file, {force: true}); fs.mkdirSync(file); assert.equal(readSubmitted(seat.dir, seat).why, 'not-regular-file', '폴더');
  fs.rmSync(file, {recursive: true, force: true});
  const real = path.join(s.home, 'real-marker.json'); fs.writeFileSync(real, JSON.stringify(own));
  fs.symlinkSync(real, file); assert.equal(readSubmitted(seat.dir, seat).why, 'not-regular-file', '내용이 맞는 파일을 가리키는 링크도 거절한다');
  put({...own, askId: 'other-ask'}); assert.equal(readSubmitted(seat.dir, seat).why, 'other-call');
  put({...own, session: other.session}); assert.equal(readSubmitted(seat.dir, seat).why, 'other-call', '다른 자리의 세션 이름');
  put({...own, panePid: String(Number(seat.panePid) + 1)}); assert.equal(readSubmitted(seat.dir, seat).why, 'other-call');
  put({...own, dir: other.dir}); assert.equal(readSubmitted(seat.dir, seat).why, 'other-call');
  put({askId: seat.askId, session: seat.session, dir: seat.dir}); assert.equal(readSubmitted(seat.dir, seat).why, 'other-call', 'panePid 없음');
  // 탭 판정: 표지가 맞고 세션이 살아 있으면 ok, 거짓 표지·끝났다는 판정·없어진 세션이면 아니다.
  put({...own, askId: 'other-ask'}); assert.deepEqual(submittedTabCheck(seat.dir, seat, {run: s.run}), {ok: false, why: 'other-call'});
  put(own);
  assert.deepEqual(submittedTabCheck(seat.dir, seat, {run: s.run}), {ok: true});
  fs.writeFileSync(path.join(seat.dir, 'outcome.json'), JSON.stringify({reason: 'ok'}));
  assert.deepEqual(submittedTabCheck(seat.dir, seat, {run: s.run}), {ok: false, why: 'session-ended'}, '자식이 끝났다는 판정을 썼다');
  fs.rmSync(path.join(seat.dir, 'outcome.json'), {force: true});
  assert.deepEqual(submittedTabCheck(seat.dir, seat, {run: s.run}), {ok: true});
  assert.equal(killOwn(seat.dir, {run: s.run, reason: 'test'}).killed, true);
  assert.deepEqual(submittedTabCheck(seat.dir, seat, {run: s.run}), {ok: false, why: 'session-ended'}, '세션이 없다');
  killOwn(other.dir, {run: s.run, reason: 'test'});
});

test('키 조건 (가): 시작 화면이 업데이트 선택 창·번호 선택 창이면 키를 하나도 보내지 않고 관문에서 끝난다', {skip}, async t => {
  await Promise.all(['update', 'choice'].map(async startup => {
    const s = setup(t, {default: {startup}});
    const [seat] = s.open();
    const gate = await passGate(seat, {...s.deps, timing: {...TIMING, startupMs: 1200}});
    assert.equal(gate.ok, false, startup);
    assert.match(gate.why, /^startup:/, startup);
    assert.equal(s.keys('m1').any, 0, `${startup}: 키 0회`);
    // 관문의 기다림과 별개로, 한 줄 넣기 자체도 붙여넣기 직전 검사에서 멈춘다(붙여넣기도 Enter도 나가지 않는다).
    for (const line of [ASK_LINE]) {
      assert.throws(() => sendLine(seat, line, {run: s.run, keyGapS: '0.1'}),
        error => error.code === 'KADAN_SENIOR_KEY_WITHHELD' && error.stage === 'paste' && error.delivery === 'not-sent', startup);
    }
    assert.equal(s.keys('m1').any, 0, `${startup}: 직접 넣어도 키 0회`);
    closeSeat(seat, s.deps);
  }));
});

test('키 조건 (나): 붙인 뒤 업데이트 선택 창으로 바뀌면 Enter 0회', {skip}, async t => {
  // 질문 줄을 붙인 직후 창이 바뀐다 → 관문은 키를 보내지 않으므로 Enter는 한 번도 나가지 않는다.
  const b = setup(t, {default: {afterPaste: 'update', afterPasteOn: 'ask'}});
  const [seat] = b.open();
  assert.deepEqual(await passGate(seat, b.deps), {ok: true});
  assert.equal(b.keys('m1').any, 0, '관문은 키를 보내지 않는다');
  const outcome = await askSeat(seat, b.deps);
  assert.equal(outcome.reason, 'call-failed');
  assert.match(outcome.detail, /^key:(selection-below-composer|composer-not-own-line) /);
  assert.equal(b.keys('m1').enter, 0); assert.equal(b.keys('m1').overlayEnter, 0);
  assert.deepEqual(b.keys('m1').submitted, []);
  closeSeat(seat, b.deps);
});

test('관문: 허용 목록 파일이 없어도 연결된 MCP와 무관하게 통과하고 /mcp 키는 0회다. out이 git 안이면 거절한다', {skip}, async t => {
  const cases = [
    // 허용 목록 파일 없음: 관문이 /mcp를 넣지도 목록 파일을 만들지도 않는다.
    async () => {
      const none = setup(t);
      const [seat] = none.open();
      assert.deepEqual(await passGate(seat, none.deps), {ok: true});
      assert.equal(fs.existsSync(path.join(none.home, 'senior-mcp-allow')), false);
      assert.equal(none.keys('m1').any, 0, '관문은 키를 보내지 않는다');
      assert.deepEqual(none.keys('m1').submitted, []);
      closeSeat(seat, none.deps);
    },
    // 모르는 MCP 서버(허용 목록에 없는 이름)가 연결돼 있어도, 연결 중·모르는 줄이어도 막지 않는다.
    async () => {
      const extra = setup(t, {default: {mcp: [['codex_worktrees', 'connected', 3], ['fixture-x', 'connected', 2],
        ['fixture-a', 'starting', 0]]}});
      const [seat] = extra.open();
      assert.deepEqual(await passGate(seat, extra.deps), {ok: true});
      assert.equal(extra.keys('m1').any, 0);
      closeSeat(seat, extra.deps);
    },
    // out/이 git 저장소 안: codex를 띄우지도 않는다.
    async () => {
      const git = setup(t);
      const [seat] = git.open();
      assert.equal(spawnSync('git', ['init', '-q', seat.dir]).status, 0);
      assert.deepEqual(await passGate(seat, git.deps), {ok: false, why: 'out-inside-git'});
      assert.equal(fs.existsSync(path.join(git.log, 'm1.env.json')), false);
      assert.equal(fs.existsSync(seat.gate), false);
      assert.equal(git.keys('m1').any, 0);
      closeSeat(seat, git.deps);
    },
  ];
  await Promise.all(cases.map(run => run()));
});

test('ok 오판 막기: 표지만·표지 둘·쓰는 중·일하는 표시를 못 봄·링크·크기 초과는 ok가 아니다', {skip}, async t => {
  const cases = [['marker-only', 'empty', 'marker-only'], ['marker-twice', 'empty', 'marker-repeated'], ['partial', 'empty', 'no-marker'],
    ['none', 'empty', 'no-answer-file'], ['instant', 'empty', 'no-work-seen'], ['symlink', 'empty', 'answer-not-regular-file'],
    ['big', 'empty', 'answer-too-big']];
  await Promise.all(cases.map(async ([answer, reason, detail]) => {
    const s = setup(t);
    // 가짜 화면은 askSeat이 일하는 화면을 한 번 읽을 때까지 일을 끝내지 않는다. 일곱 자리가 한 프로세스에서 돌고 한 줄 넣기가 동기라,
    // 고정 1.2초만 일하면 다른 자리의 입력(자리마다 0.3초 이상)에 막힌 사이 일이 끝나 no-work-seen이 된다(2026-12-18 CI 실패).
    // 일하는 표시가 아예 없는 instant는 이 파일과 무관하게 바로 끝난다.
    const workSeen = path.join(s.home, 'work-seen');
    s.setPlan({default: {answer, workUntil: workSeen}});
    const run = Object.assign((args, input) => {
      const out = s.run(args, input);
      if (args[0] === 'capture-pane' && out.includes('• Working (')) fs.writeFileSync(workSeen, '');
      return out;
    }, {try: s.run.try, socket: s.run.socket, home: s.home});
    const [seat] = s.open();
    assert.deepEqual(await passGate(seat, s.deps), {ok: true}, answer);
    assert.deepEqual(await askSeat(seat, {...s.deps, run}), {reason, detail}, answer);
    assert.equal(fs.existsSync(workSeen), answer !== 'instant', `${answer}: 일하는 화면을 봤는가`);
    closeSeat(seat, s.deps);
  }));
});

test('ok 오판 막기: 옛 답 파일이 있으면 부르지 않고, 일하는 화면에 표지가 있어도 ok가 아니라 시간 초과다(표지와 겹침)', {skip}, async t => {
  const old = setup(t);
  const askId = randomUUID();
  const dir = path.join(old.home, 'advice', askId, '1-codex-m1');
  fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'out', 'result.txt'), `옛 답\n${markerOf(TOKEN)}\n`);
  assert.throws(() => openSeats({home: old.home, run: old.run, askId, deadlineAt: Date.now() + 30_000,
    calls: [{dir, model: 'm1', effort: 'low', token: TOKEN, timing: TIMING}]}), /답 파일이 이미 있다/);
  assert.deepEqual(old.sessions(), []);
  const s = setup(t, {default: {answer: 'working-forever'}});
  // 상한 5초: 관문(약 1~2초)을 지난 뒤 일하는 화면이 상한까지 이어지는지 본다. 예전 9초는 기다림만 길었다(2026-11-20).
  const [seat] = s.open(1, {deadlineAt: Date.now() + 5000});
  assert.deepEqual(await passGate(seat, s.deps), {ok: true});
  // 답 파일은 이미 완성된 표지를 갖고 있지만 화면이 계속 일하는 중이다.
  assert.deepEqual(await askSeat(seat, s.deps), {reason: 'timeout', detail: 'deadline'});
  assert.match(fs.readFileSync(path.join(seat.out, 'result.txt'), 'utf8'), new RegExp(markerOf(TOKEN)));
  closeSeat(seat, s.deps);
});

test('한도: 한도 화면은 limit, 한도 낱말이 답에만 있으면 ok. pane이 죽으면 call-failed', {skip}, async t => {
  const cases = [['limit', {reason: 'limit', detail: 'limit-screen'}], ['capacity', {reason: 'limit', detail: 'limit-screen'}],
    ['limit-in-answer', {reason: 'ok', answer: '결론: usage limit 과 429 낱말은 답의 일부다\n근거: rate limit 문서'}],
    ['exit', {reason: 'call-failed', detail: 'pane-dead'}]];
  await Promise.all(cases.map(async ([answer, want]) => {
    const s = setup(t, {default: {answer}});
    const [seat] = s.open();
    assert.deepEqual(await passGate(seat, s.deps), {ok: true}, answer);
    assert.deepEqual(await askSeat(seat, s.deps), want, answer);
    assert.equal(s.keys('m1').enter, 1, `${answer}: 재시도 없음`);
    closeSeat(seat, s.deps);
  }));
});

test('시작하자마자 죽은 codex는 관문에서 pane-dead로 끝난다', {skip}, async t => {
  const s = setup(t, {default: {startup: 'exit'}});
  const [seat] = s.open();
  assert.deepEqual(await passGate(seat, s.deps), {ok: false, why: 'startup:pane-dead'});
});

test('동시 상한: 3+2는 아무도 못 만들고 2+2는 된다. 한 세션을 만든 뒤 다음이 실패하면 만든 것을 끈다', {skip}, t => {
  const s = setup(t);
  const first = s.open(2);
  assert.equal(s.sessions().length, 2);
  const [third] = s.open(1);
  assert.throws(() => s.open(2), /자리가 모자란다\(지금 3개 \+ 이번 2명 > 4\)/);
  assert.equal(s.sessions().length, 3);
  killOwn(third.dir, {run: s.run});
  assert.equal(s.open(2).length, 2);
  assert.equal(s.sessions().length, 4);
  for (const seat of first) killOwn(seat.dir, {run: s.run});
  // 부분 생성: 둘째 세션 만들기가 실패하면 첫째 자기 세션을 끄고 던진다.
  let made = 0;
  const flaky = Object.assign((args, input) => {
    if (args[0] === 'new-session' && ++made === 2) throw new Error('세션 생성 실패(주입)');
    return s.run(args, input);
  }, {try: s.run.try, socket: s.run.socket, home: s.home});
  const before = s.sessions();
  assert.throws(() => s.open(2, {run: flaky}), /세션 생성 실패\(주입\)/);
  assert.deepEqual(s.sessions(), before);
  assert.equal(fs.existsSync(path.join(s.home, 'senior-seats.lock')), false);
});

test('동시 상한 교차: 2개가 있을 때 두 호출이 동시에 2명씩 잡으려 하면 하나만 되고 합은 4를 넘지 않는다', {skip}, async t => {
  const s = setup(t);
  s.open(2);
  const script = path.join(s.home, 'race.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; import path from 'node:path'; import {randomUUID} from 'node:crypto';
import {openSeats, seniorSocket, seniorTmux} from ${JSON.stringify(new URL('../src/senior-session.mjs', import.meta.url).href)};
const home = process.env.KADAN_HOME, askId = randomUUID();
const run = seniorTmux({socket: seniorSocket(process.env, home), home});
const calls = [1, 2].map(n => { const dir = path.join(home, 'advice', askId, n + '-codex-m' + n); fs.mkdirSync(dir, {recursive: true});
  return {dir, model: 'm' + n, effort: 'low', token: 'aaaaaaaa'}; });
try { openSeats({home, run, askId, calls, deadlineAt: Date.now() + 30000}); console.log('opened'); }
catch (error) { console.log(/자리가 모자란다/.test(error.message) ? 'refused' : 'error:' + error.message); }
process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); // 부른 쪽이 닫을 때까지 살아 있다(도는 호출)
`);
  const children = [];
  const one = () => new Promise(resolve => {
    const child = spawn(process.execPath, [script], {env: s.env, stdio: ['pipe', 'pipe', 'inherit']});
    children.push(child);
    child.stdout.once('data', data => resolve(String(data).trim()));
  });
  t.after(() => children.forEach(child => child.stdin.end()));
  const results = await Promise.all([one(), one()]);
  assert.deepEqual(results.sort(), ['opened', 'refused']);
  assert.equal(s.sessions().length, 4);
});

test('끄기 확인은 그대로다 — PID가 바뀐 pane·생성 식별값이 다른 기록으로는 끄지 못한다. 예약 종료는 걸지 않고, 옛 예약이 부르는 reap은 세션을 끄지 않는다', {skip}, async t => {
  const s = setup(t);
  const [seat] = s.open();
  // 같은 이름의 세션에 다른 프로세스가 들어앉았다(pane PID가 기록과 다르다).
  s.run(['respawn-pane', '-k', '-t', `=${seat.session}:`, 'sleep 600']);
  assert.deepEqual(killOwn(seat.dir, {run: s.run}), {killed: false, why: 'pid-differs'});
  assert.deepEqual(s.sessions(), [seat.session]);
  assert.equal(readRecord(seat.dir).killSkipped, 'pid-differs');
  s.run(['kill-session', '-t', `=${seat.session}`]);
  // 생성 식별값이 다른 기록으로는 끄지 못한다.
  const [other] = s.open();
  fs.writeFileSync(path.join(other.dir, 'session.json'), JSON.stringify({...readRecord(other.dir), askId: randomUUID()}));
  assert.deepEqual(killOwn(other.dir, {run: s.run}), {killed: false, why: 'generation-differs'});
  assert.deepEqual(s.sessions(), [other.session]);
  s.run(['kill-session', '-t', `=${other.session}`]);
  // 상한+여유가 지나도 tmux 서버가 세션을 끄지 않는다(예약이 없다). 기록의 만료 시각으로 끝난 호출임을 알 뿐이다.
  const [timed] = s.open(1, {deadlineAt: Date.now() + 300, reapMarginMs: 300});
  await sleep(1500);
  assert.deepEqual(s.sessions(), [timed.session]);
  assert.equal(readRecord(timed.dir).endedAt, undefined);
  assert.deepEqual(seniorSessionStates({home: s.home, run: s.run}).map(row => [row.name, row.state]), [[timed.session, 'kept']]);
  // 이미 떠 있는 tmux 서버에 걸린 옛 예약이 새 진입 파일의 reap을 부른다: 세션을 끄지 않고 tmux를 한 번도 부르지 않으며 끝남만 적는다.
  const before = tmuxCalls(s).length;
  const reap = spawnSync(process.execPath, [SESSION_ENTRY, 'reap', timed.dir], {env: s.env, encoding: 'utf8'});
  assert.equal(reap.status, 0);
  assert.deepEqual(tmuxCalls(s).slice(before), [], 'reap은 tmux 호출 0회');
  assert.deepEqual(s.sessions(), [timed.session]);
  assert.deepEqual([readRecord(timed.dir).endReason, Boolean(readRecord(timed.dir).keptAt)], ['scheduled', true]);
  // 이미 끝남이 적힌 세션(남긴 세션)에 옛 예약이 와도 끝난 이유는 그대로다.
  const [done] = s.open();
  markKept(done.dir, 'ok');
  spawnSync(process.execPath, [SESSION_ENTRY, 'reap', done.dir], {env: s.env, encoding: 'utf8'});
  assert.equal(readRecord(done.dir).endReason, 'ok');
  assert.deepEqual(s.sessions().sort(), [timed.session, done.session].sort());
});

test('분류: 끝난 호출이고 기록 대조가 맞는 세션만 남긴 세션이다 — 기록 없는 세션·도는 호출·기록이 다른 세션·다른 홈의 세션은 진행 중으로 센다. 다음 호출은 남긴 세션을 끄지 않는다', {skip}, t => {
  const s = setup(t);
  const [ended] = s.open(), [running] = s.open(), [changed] = s.open(), [gone] = s.open();
  const patch = (seat, more) => fs.writeFileSync(path.join(seat.dir, 'session.json'), JSON.stringify({...readRecord(seat.dir), ...more}));
  markKept(ended.dir, 'ok');                            // 끝남 기록이 있다
  patch(changed, {panePid: '1', endedAt: 'x'});         // 끝났다고 적혀 있지만 pane PID가 기록과 다르다
  patch(gone, {ownerPid: 2 ** 22 + 12345});             // 부른 프로세스가 없다(끝남 기록 없이 죽은 호출)
  s.run(['new-session', '-d', '-s', 'senior-foreign', 'sleep 600']); // 기록 없는 남의 세션(옵션 없음)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kso-'));
  s.run(['new-session', '-d', '-s', 'senior-elsewhere', 'sleep 600']);
  s.run(['set-option', '-t', '=senior-elsewhere:', '@kadan_senior_dir', outside]);
  fs.writeFileSync(path.join(outside, 'session.json'), JSON.stringify({session: 'senior-elsewhere', dir: outside, endedAt: 'x',
    socket: s.run.socket, askId: 'a', panePid: '1'}));
  const states = now => Object.fromEntries(seniorSessionStates({home: s.home, run: s.run, ...(now ? {now} : {})}).map(row => [row.name, row.state === 'kept' ? 'kept' : row.why]));
  const before = tmuxCalls(s).length, records = [ended, running, changed, gone].map(seat => fs.readFileSync(path.join(seat.dir, 'session.json'), 'utf8'));
  assert.deepEqual(states(), {[ended.session]: 'kept', [gone.session]: 'kept', [running.session]: 'running', [changed.session]: 'pid-differs',
    'senior-foreign': 'no-record', 'senior-elsewhere': 'outside-home'});
  // 분류는 읽기만 한다: tmux 명령은 목록·조회뿐이고 기록은 그대로다.
  assert.deepEqual(tmuxCalls(s).slice(before).filter(line => !/ (list-sessions|display-message) /u.test(line)), []);
  assert.deepEqual([ended, running, changed, gone].map(seat => fs.readFileSync(path.join(seat.dir, 'session.json'), 'utf8')), records);
  // 도는 호출(부른 프로세스가 살아 있음)은 만료 시각이 지난 뒤에만 끝난 것으로 본다.
  assert.equal(states(() => readRecord(running.dir).expiresAt)[running.session], 'running');
  assert.equal(states(() => readRecord(running.dir).expiresAt + 1)[running.session], 'kept');
  // 진행 중 4개(도는 호출·대조 실패·기록 없음·다른 홈)가 자리를 채웠다: 남긴 세션 2개는 세지 않지만 새 호출은 거절되고, 아무것도 끄지 않는다.
  const all = s.sessions().sort();
  assert.throws(() => s.open(1), /자리가 모자란다\(지금 4개 \+ 이번 1명 > 4\)/);
  assert.deepEqual(s.sessions().sort(), all);
  // 진행 중이 2개로 줄면 남긴 세션 2개가 있어도 2명을 더 부를 수 있다(남긴 세션은 4개 상한에 세지 않는다). 남긴 세션은 그대로다.
  s.run(['kill-session', '-t', '=senior-foreign']); s.run(['kill-session', '-t', '=senior-elsewhere']);
  const next = s.open(2);
  assert.deepEqual(s.sessions().sort(), [ended, running, changed, gone, ...next].map(seat => seat.session).sort(), '다음 호출이 남긴 세션을 끄지 않았다');
  assert.equal(readRecord(ended.dir).closedAt, undefined);
});

test('남긴 세션 상한: 남긴 수 + 이번 인원이 6을 넘으면 가장 오래 남긴 것부터 끄고 탭을 닫는다. 끄지 못한 세션은 그대로 두고 진행 중으로 센다', {skip}, t => {
  const s = setup(t);
  assert.equal(SENIOR_KEPT, 6);
  // 세션 6개를 차례로 남긴다(남긴 시각을 1분씩 벌린다 — 0번이 가장 오래됐다).
  const kept = [];
  for (let i = 0; i < 6; i++) {
    const [seat] = s.open();
    markKept(seat.dir, 'ok');
    fs.writeFileSync(path.join(seat.dir, 'session.json'), JSON.stringify({...readRecord(seat.dir), keptAt: new Date(Date.UTC(2026, 10, 19, 0, i)).toISOString()}));
    kept.push(seat);
  }
  assert.equal(s.sessions().length, 6, '남긴 세션 6개는 진행 중 4개 상한에 걸리지 않는다');
  // 6 + 2 > 6 → 가장 오래된 2개를 내보낸다. 내보낸 세션의 호출 폴더로 탭 닫기가 불린다.
  const closedTabs = [], before = tmuxCalls(s).length;
  const next = s.open(2, {closeKeptTab: dir => closedTabs.push(dir)});
  assert.deepEqual(closedTabs, [kept[0].dir, kept[1].dir]);
  assert.deepEqual(s.sessions().sort(), [...kept.slice(2), ...next].map(seat => seat.session).sort());
  assert.deepEqual([readRecord(kept[0].dir).closeReason, readRecord(kept[0].dir).endReason], ['evicted', 'ok']);
  assert.deepEqual(tmuxCalls(s).slice(before).filter(line => KEY_COMMAND.test(line)), [], '내보내기는 키 명령 0회');
  // 딱 6이면 내보내지 않는다(6 - 2 + 2 = 6: 남긴 4 + 이번 2).
  for (const seat of next) markKept(seat.dir, 'ok');
  assert.equal(s.sessions().length, 6);
  // 남긴 6 + 이번 1 → 1개를 내보내야 하는데 가장 오래된 것이 끌 때 대조에 실패한다(분류 뒤 pane이 바뀜): 그대로 두고 그 다음 것을 끈다.
  const oldest = kept[2];
  const racing = Object.assign((args, input) => s.run(args, input), {
    try: args => {
      if (args[0] === 'kill-session' && args.includes(`=${oldest.session}`)) return {status: 1, stdout: '', stderr: '끄기 실패(주입)'};
      return s.run.try(args);
    }, socket: s.run.socket, home: s.home});
  const [one] = s.open(1, {run: racing});
  assert.ok(s.sessions().includes(oldest.session), '끄지 못한 세션은 그대로 둔다');
  assert.ok(!s.sessions().includes(kept[3].session), '그 다음으로 오래된 것을 대신 껐다');
  assert.ok(s.sessions().includes(one.session), '남긴 세션 때문에 새 호출을 거절하지 않는다');
});

test('이름 충돌: 같은 이름의 세션이 이미 있으면 새 세션 만들기가 실패해 아무도 부르지 않는다(남긴 세션에는 키 0회, 만든 자리는 치운다)', {skip}, t => {
  const s = setup(t);
  const [old] = s.open();
  markKept(old.dir, 'ok');
  const askId = randomUUID(), clash = `senior-${askId.slice(0, 8)}-2`;
  s.run(['new-session', '-d', '-s', clash, 'sleep 600']);
  const calls = [1, 2].map(n => { const dir = path.join(s.home, 'advice', askId, `${n}-codex-m${n}`); fs.mkdirSync(dir, {recursive: true}); return {dir, model: `m${n}`, effort: 'low', token: TOKEN, timing: TIMING}; });
  const before = tmuxCalls(s).length;
  assert.throws(() => openSeats({home: s.home, run: s.run, askId, calls, deadlineAt: Date.now() + 30_000}), /new-session 실패/);
  assert.deepEqual(s.sessions().sort(), [old.session, clash].sort(), '첫 자리는 치우고, 이름이 겹친 남의 세션과 남긴 세션은 그대로다');
  assert.deepEqual(tmuxCalls(s).slice(before).filter(line => KEY_COMMAND.test(line)), []);
  assert.equal(fs.existsSync(path.join(s.log, 'm1.env.json')), false, '아무도 부르지 않았다');
});

test('정리(cleanup): 끝난 호출이고 대조가 맞는 세션만 끄고 탭을 닫는다 — 진행 중·기록 없음·대조 실패는 그대로 두고 이유를 보인다. --dry-run은 아무것도 바꾸지 않는다', {skip}, t => {
  const s = setup(t);
  const [ended] = s.open(), [running] = s.open(), [changed] = s.open();
  markKept(ended.dir, 'ok');
  fs.writeFileSync(path.join(changed.dir, 'session.json'), JSON.stringify({...readRecord(changed.dir), panePid: '1', endedAt: 'x'}));
  s.run(['new-session', '-d', '-s', 'senior-foreign', 'sleep 600']);
  const snapshot = () => JSON.stringify([s.sessions().sort(), [ended, running, changed].map(seat => fs.readdirSync(seat.dir).sort().map(name =>
    [name, fs.statSync(path.join(seat.dir, name)).isFile() ? fs.readFileSync(path.join(seat.dir, name), 'utf8') : 'dir'])), fs.readdirSync(s.home).sort()]);
  // --dry-run: 무엇을 끌지만 돌려주고 세션·기록·탭·잠금 어느 것도 바꾸지 않는다. tmux 명령은 목록·조회뿐이다.
  const tabs = [], closeTab = dir => { tabs.push(dir); return {tab: 'closed'}; };
  const was = snapshot(), before = tmuxCalls(s).length;
  const dry = cleanupSeniorSessions({home: s.home, run: s.run, dryRun: true, closeTab});
  assert.deepEqual(Object.fromEntries(dry.map(row => [row.session, row.action === 'left' ? row.why : row.action])),
    {[ended.session]: 'would-close', [running.session]: 'running', [changed.session]: 'pid-differs', 'senior-foreign': 'no-record'});
  assert.equal(snapshot(), was, '--dry-run은 바꾸는 것이 0');
  assert.deepEqual(tabs, []);
  assert.deepEqual(tmuxCalls(s).slice(before).filter(line => !/ (list-sessions|display-message) /u.test(line)), []);
  const row = dry.find(item => item.session === ended.session);
  assert.deepEqual([row.runner, row.model, row.endReason, row.dir, Boolean(row.createdAt), Boolean(row.keptAt)], ['codex', 'm1', 'ok', ended.dir, true, true]);
  // 본 실행: 남긴 세션 하나만 끄고 그 호출 폴더로 탭 닫기를 부른다. tmux 명령은 목록·조회·세션 끄기뿐이다(키 0회).
  const mark = tmuxCalls(s).length;
  const done = cleanupSeniorSessions({home: s.home, run: s.run, closeTab});
  assert.deepEqual(Object.fromEntries(done.map(item => [item.session, item.action === 'left' ? item.why : item.action])),
    {[ended.session]: 'closed', [running.session]: 'running', [changed.session]: 'pid-differs', 'senior-foreign': 'no-record'});
  assert.deepEqual(tabs, [ended.dir]);
  assert.deepEqual(done.find(item => item.session === ended.session).tab, {tab: 'closed'});
  assert.deepEqual(s.sessions().sort(), [running.session, changed.session, 'senior-foreign'].sort());
  assert.deepEqual(tmuxCalls(s).slice(mark).filter(line => !/ (list-sessions|display-message|kill-session) /u.test(line)), [], '정리 명령의 tmux 명령은 세 가지뿐이다');
  assert.equal(readRecord(ended.dir).closeReason, 'cleanup');
  assert.equal(fs.existsSync(path.join(s.home, 'senior-seats.lock')), false);
  // 자리 잠금이 잡혀 있으면(다른 호출이 자리를 잡는 중) 본 실행은 거절하고 아무것도 끄지 않는다. --dry-run은 잠금 없이 본다.
  fs.mkdirSync(path.join(s.home, 'senior-seats.lock'));
  assert.throws(() => cleanupSeniorSessions({home: s.home, run: s.run}), /자리 잠금을 얻지 못했다/);
  assert.equal(cleanupSeniorSessions({home: s.home, run: s.run, dryRun: true}).length, 3);
  fs.rmdirSync(path.join(s.home, 'senior-seats.lock'));
});

// ---- 수정 라운드(검수 F1·F2) 회귀 시험 ----

// 생성 마무리 중 실패를 주입한다: at(args)가 참인 첫 명령에서 before(세션 이름)를 부른 뒤 던진다.
// failQuery면 정리 때의 세션 조회(display-message)가 실패한 것으로 돌려준다. 만든 세션 이름을 돌려준다.
function breakCreate(s, at, before = () => {}, {failQuery = false} = {}) {
  let session = null, broke = false;
  const run = Object.assign((args, input) => {
    if (args[0] === 'new-session') session = args[args.indexOf('-s') + 1];
    else if (!broke && session && at(args)) { broke = true; before(session); throw new Error('생성 마무리 실패(주입)'); }
    return s.run(args, input);
  }, {
    try: args => broke && failQuery && args[0] === 'display-message'
      ? {status: 1, stdout: '', stderr: '조회 실패(주입)'} : s.run.try(args),
    socket: s.run.socket, home: s.home,
  });
  assert.throws(() => s.open(1, {run}), /생성 마무리 실패\(주입\)/);
  assert.ok(broke, '주입 지점에 닿았다');
  return session;
}
// 둘째 자리 만들기(new-session)에서 실패를 주입한다: 기록까지 쓴 첫째 자리를 openSeats가 같은 확인(killOwn)으로 치우는 길이다.
// before(첫째 세션 이름)를 부른 뒤 던진다. failQuery면 그 뒤의 세션 조회(display-message)가 실패한다. 첫째 세션 이름을 돌려준다.
function breakSecond(s, before = () => {}, {failQuery = false} = {}) {
  let first = null, broke = false;
  const run = Object.assign((args, input) => {
    if (args[0] === 'new-session') {
      if (first) { broke = true; before(first); throw new Error('둘째 자리 실패(주입)'); }
      first = args[args.indexOf('-s') + 1];
    }
    return s.run(args, input);
  }, {
    try: args => broke && failQuery && args[0] === 'display-message'
      ? {status: 1, stdout: '', stderr: '조회 실패(주입)'} : s.run.try(args),
    socket: s.run.socket, home: s.home,
  });
  assert.throws(() => s.open(2, {run}), /둘째 자리 실패\(주입\)/);
  assert.ok(broke, '주입 지점에 닿았다');
  return first;
}
const isSetAsk = args => args[0] === 'set-option' && args.includes('@kadan_senior_ask');
const cleanupNote = dir => JSON.parse(fs.readFileSync(path.join(dir, 'create-cleanup.json'), 'utf8'));

test('부분 생성 실패 정리(F1): 기록이 있는 세션은 소유 확인이 맞을 때만 끈다 — PID·세대·기록이 바뀌었거나 조회가 실패하면 이름만으로 끄지 않는다', {skip}, t => {
  const s = setup(t);
  // 마지막 세션을 끈 직후에도 같은 시험 소켓에서 다음 사례를 시작한다.
  s.run(['start-server', ';', 'set-option', '-s', 'exit-empty', 'off']);
  const drop = name => s.run(['kill-session', '-t', `=${name}`]);
  // 정상 대조: 다음 자리 만들기가 실패하면 방금 만든 자기 세션을 치운다.
  breakSecond(s);
  assert.deepEqual(s.sessions(), []);
  assert.equal(readRecord(s.lastDir()).endReason, 'partial-create');
  // 같은 이름의 세션에 다른 프로세스가 들어앉았다(pane PID가 기록과 다르다) → 끄지 않고 이유를 남긴다.
  let session = breakSecond(s, name => s.run(['respawn-pane', '-k', '-t', `=${name}:`, 'sleep 600']));
  assert.deepEqual(s.sessions(), [session], 'PID가 바뀐 세션은 남아 있어야 한다');
  assert.equal(readRecord(s.lastDir()).killSkipped, 'pid-differs');
  drop(session);
  // 생성 식별값(세션 옵션의 askId)이 바뀌었다.
  session = breakSecond(s, name => s.run(['set-option', '-t', `=${name}:`, '@kadan_senior_ask', randomUUID()]));
  assert.deepEqual(s.sessions(), [session], '세대가 바뀐 세션은 남아 있어야 한다');
  assert.equal(readRecord(s.lastDir()).killSkipped, 'generation-differs');
  drop(session);
  // 기록이 못 읽게 바뀌었다: 무엇이 자기 것인지 견줄 근거가 없다.
  session = breakSecond(s, () => fs.writeFileSync(path.join(s.lastDir(), 'session.json'), '{깨진 기록'));
  assert.deepEqual(s.sessions(), [session], '기록을 못 읽으면 남아 있어야 한다');
  drop(session);
  // 정리 때 세션 조회가 실패했다: 확인하지 못한 세션을 이름만으로 끄지 않는다.
  session = breakSecond(s, () => {}, {failQuery: true});
  assert.deepEqual(s.sessions(), [session], '조회가 실패하면 남아 있어야 한다');
  assert.equal(readRecord(s.lastDir()).killSkipped, 'query-failed');
  assert.equal(readRecord(s.lastDir()).endedAt, undefined, '확인하지 못한 세션을 끝난 것으로 적지 않는다');
  drop(session);
});

test('부분 생성 실패 정리(F1): 기록을 쓰기 전 단계도 방금 읽은 PID·세대와 견준 뒤에만 끈다', {skip}, t => {
  const s = setup(t);
  // 마지막 세션을 끈 직후에도 같은 시험 소켓에서 다음 사례를 시작한다.
  s.run(['start-server', ';', 'set-option', '-s', 'exit-empty', 'off']);
  const drop = name => s.run(['kill-session', '-t', `=${name}`]);
  // 정상 대조: 옵션 설정이 실패했고 pane은 그대로다 → 방금 읽은 PID와 같으므로 치운다.
  breakCreate(s, isSetAsk);
  assert.deepEqual(s.sessions(), []);
  assert.equal(fs.existsSync(path.join(s.lastDir(), 'session.json')), false);
  // pane PID를 읽지 못했다: 견줄 PID가 없으므로 끄지 않는다(대기 셸은 문이 안 열려 60초 뒤 스스로 끝난다).
  let session = breakCreate(s, args => args[0] === 'display-message');
  assert.deepEqual(s.sessions(), [session], 'PID를 모르는 세션은 남아 있어야 한다');
  assert.deepEqual([cleanupNote(s.lastDir()).session, cleanupNote(s.lastDir()).why], [session, 'pid-unknown']);
  drop(session);
  // 옵션 설정이 실패하는 사이 pane이 바뀌었다.
  session = breakCreate(s, isSetAsk, name => s.run(['respawn-pane', '-k', '-t', `=${name}:`, 'sleep 600']));
  assert.deepEqual(s.sessions(), [session], 'PID가 바뀐 세션은 남아 있어야 한다');
  assert.equal(cleanupNote(s.lastDir()).why, 'pid-differs');
  drop(session);
  // 옵션 설정이 실패하는 사이 다른 호출 폴더를 가리키게 바뀌었다.
  session = breakCreate(s, isSetAsk, name => s.run(['set-option', '-t', `=${name}:`, '@kadan_senior_dir', '/somewhere/else']));
  assert.deepEqual(s.sessions(), [session], '세대가 바뀐 세션은 남아 있어야 한다');
  assert.equal(cleanupNote(s.lastDir()).why, 'generation-differs');
  drop(session);
  // 정리 때 조회가 실패했다.
  session = breakCreate(s, isSetAsk, () => {}, {failQuery: true});
  assert.deepEqual(s.sessions(), [session], '조회가 실패하면 남아 있어야 한다');
  assert.equal(cleanupNote(s.lastDir()).why, 'query-failed');
  drop(session);
});

// tmux 없이 화면을 글로 흉내 낸다(가짜 시계 시험용). 붙여넣은 글은 입력칸에 보이고 Enter를 받으면 제출된다.
// afterEnter(제출한 줄, 그 뒤 몇 번째 화면 읽기인가) → 화면 글. on(명령 이름)은 시계를 움직이는 자리다.
function scripted({afterEnter = () => null, on = () => {}} = {}) {
  const STATUS = '  fake low · ~/fake/out';
  const keys = [];
  let buffer = '', text = '', submitted = null, reads = 0;
  const idle = () => `› ${text}\n\n${STATUS}\n`;
  const call = (args, input) => {
    on(args[0]);
    switch (args[0]) {
      case 'capture-pane': return (submitted != null ? afterEnter(submitted, reads++) : null) ?? idle();
      case 'display-message': return args.at(-1) === '#{pane_in_mode}' ? '0' : '123|0';
      case 'load-buffer': buffer = input; return '';
      case 'paste-buffer': text = buffer; keys.push('paste'); return '';
      case 'send-keys': keys.push(args.at(-1)); submitted = text; text = ''; reads = 0; return '';
      default: return '';
    }
  };
  const run = Object.assign(call, {try: args => ({status: 0, stdout: call(args), stderr: ''}), socket: 'scripted', home: null});
  return {run, keys};
}
const FAST = {...TIMING, pollMs: 1, settleMs: 5, keyGapS: '0', idleConfirm: 2};
const noSleepSpawn = () => ({status: 0, stdout: '', stderr: ''});

test('시간 상한(F2): 질문은 붙여넣기 직전·Enter 직전에 남은 시간을 다시 본다 — 끝났으면 새 입력 없이 timeout이다', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ksd-'));
  const seat = {session: 'senior-fake', panePid: '123', line: ASK_LINE, out, marker: markerOf(TOKEN), deadlineAt: 10_000};
  // 대조: 상한이 충분하면 한 줄을 넣고, 일하는 표시 뒤 쉬는 화면에서 답을 받는다(붙여넣기 1회 + Enter 1회).
  fs.writeFileSync(path.join(out, 'result.txt'), `결론: 답\n${markerOf(TOKEN)}\n`);
  const ok = scripted({afterEnter: (line, read) => read < 2 ? `› ${line}\n\n• Working (1s • esc to interrupt)\n\n› \n\n  fake low · ~/fake/out\n` : null});
  assert.deepEqual(await askSeat(seat, {run: ok.run, now: () => 1000, sleep: async () => {}, timing: FAST, spawn: noSleepSpawn}),
    {reason: 'ok', answer: '결론: 답'});
  assert.deepEqual(ok.keys, ['paste', 'Enter']);
  // 이미 끝난 호출: 화면이 멀쩡해도 아무것도 넣지 않는다.
  const late = scripted();
  const lateOutcome = await askSeat(seat, {run: late.run, now: () => 10_001, sleep: async () => {}, timing: FAST, spawn: noSleepSpawn});
  assert.deepEqual(late.keys, [], '상한이 지난 뒤에는 붙여넣기도 Enter도 나가지 않는다');
  assert.deepEqual(lateOutcome, {reason: 'timeout', detail: 'deadline:before-ask'});
  // 붙여넣기 직전에 끝났다(전송 준비 중에 시계가 넘어감): 붙여넣기 0회 · Enter 0회.
  let clock = 9_999;
  const beforePaste = scripted({on: name => { if (name === 'load-buffer') clock = 10_000; }});
  const pasteOutcome = await askSeat(seat, {run: beforePaste.run, now: () => clock, sleep: async () => {}, timing: FAST, spawn: noSleepSpawn});
  assert.deepEqual(beforePaste.keys, [], '붙여넣기 직전에 끝났으면 붙여넣기도 Enter도 나가지 않는다');
  assert.deepEqual(pasteOutcome, {reason: 'timeout', detail: 'deadline:paste'});
  // Enter 직전에 끝났다(붙여넣기와 Enter 사이에 시계가 넘어감): 글은 붙었지만 제출(Enter)은 0회다.
  clock = 9_999;
  const beforeEnter = scripted();
  const tick = () => { clock = 10_000; return {status: 0, stdout: '', stderr: ''}; };
  const enterOutcome = await askSeat(seat, {run: beforeEnter.run, now: () => clock, sleep: async () => {}, timing: FAST, spawn: tick});
  assert.deepEqual(beforeEnter.keys, ['paste'], 'Enter 직전에 끝났으면 Enter는 나가지 않는다');
  assert.deepEqual(enterOutcome, {reason: 'timeout', detail: 'deadline:enter'});
});

test('시간 상한(F2): 관문은 키를 보내지 않고, 준비 중에 상한이 끝났으면 timeout이다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-'));
  const dir = path.join(home, 'advice', 'ask', '1-codex-m1');
  fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
  const seat = {session: 'senior-fake', panePid: '123', dir, out: path.join(dir, 'out'), gate: path.join(dir, 'launch'), deadlineAt: 10_000};
  const notGit = () => ({status: 128, stdout: '', stderr: 'not a git repository'});
  // 대조: 상한이 충분하면 키 없이 통과한다(/mcp도 넣지 않는다).
  const fine = scripted({});
  assert.deepEqual(await passGate(seat, {run: fine.run, home, now: () => 1000, sleep: async () => {}, timing: FAST, spawn: notGit}), {ok: true});
  assert.deepEqual(fine.keys, []);
  // 준비(빈 입력칸 뒤 기다림) 중에 상한이 끝났다: 키 0회, timeout.
  let clock = 9_000;
  const slow = scripted({});
  const gate = await passGate(seat, {run: slow.run, home, now: () => clock, sleep: async () => { clock = 10_000; }, timing: FAST, spawn: notGit});
  assert.deepEqual(slow.keys, [], '준비 중에 끝났으면 키 0회');
  assert.deepEqual([gate.ok, gate.why, gate.timeout], [false, 'deadline', true]);
});

// ---- 수정 2(재검수 2라운드) 회귀 시험 ----

test('시간 상한(F2): 화면을 다시 읽는 동안 상한이 끝나면 그 키를 보내지 않는다 — 검사는 키 명령 바로 앞이다', () => {
  // 마감 10000, 시작 9990. 화면 읽기는 외부 tmux 호출이라 시간이 든다: n번째 화면 읽기에서 시계가 마감으로 넘어간다.
  const attempt = expireAtCapture => {
    let clock = 9990, captures = 0, buffer = '', text = '';
    const keys = [];
    const run = (args, input) => {
      switch (args[0]) {
        case 'capture-pane':
          captures += 1;
          if (captures === expireAtCapture) clock = 10_000;
          else if (expireAtCapture == null) clock += 1;
          return `› ${text}\n\n  fake low · ~/fake/out\n`;
        case 'display-message': return args.at(-1) === '#{pane_in_mode}' ? '0' : '123|0';
        case 'load-buffer': buffer = input; return '';
        case 'paste-buffer': text = buffer; keys.push({key: 'paste', at: clock}); return '';
        case 'send-keys': keys.push({key: args.at(-1), at: clock}); return '';
        default: return '';
      }
    };
    let error = null;
    try { sendLine({session: 'senior-fake', panePid: '123', deadlineAt: 10_000}, ASK_LINE, {run, now: () => clock, spawn: noSleepSpawn, keyGapS: '0'}); }
    catch (thrown) { error = {code: thrown.code, why: thrown.why, stage: thrown.stage, delivery: thrown.delivery}; }
    return {keys, error};
  };
  // 대조: 화면 읽기가 마감 전에 끝나면 붙여넣기와 Enter가 나간다.
  const fine = attempt(null);
  assert.equal(fine.error, null);
  assert.deepEqual(fine.keys.map(k => k.key), ['paste', 'Enter']);
  assert.ok(fine.keys.every(k => k.at < 10_000));
  // 붙여넣기 직전 화면(신뢰 창 확인 뒤 두 번째 화면 읽기)을 읽는 동안 끝났다: 붙여넣기 0회.
  const paste = attempt(2);
  assert.deepEqual(paste.keys, [], '화면을 읽고 나니 상한이 지났으면 붙여넣기를 보내지 않는다');
  assert.deepEqual(paste.error, {code: 'KADAN_SENIOR_KEY_WITHHELD', why: 'deadline', stage: 'paste', delivery: 'not-sent'});
  // Enter 직전 화면(세 번째 화면 읽기)을 읽는 동안 끝났다: Enter 0회.
  const enter = attempt(3);
  assert.deepEqual(enter.keys.map(k => k.key), ['paste'], '화면을 읽고 나니 상한이 지났으면 Enter를 보내지 않는다');
  assert.deepEqual([enter.error?.why, enter.error?.stage], ['deadline', 'enter']);
});

test('세션 조회 분류: tmux가 "없다"고 확정한 문구만 세션 없음이고, 접속 권한 오류 같은 실패는 조회 실패다(끝남으로 적지 않는다)', () => {
  const cases = [
    ['서버 없음', 'no server running on /fake/socket', 'no-session'],
    ['소켓 파일 없음', 'error connecting to /fake/socket (No such file or directory)', 'no-session'],
    ['세션 없음', "can't find session: senior-fake", 'no-session'],
    ['접속 권한 오류', 'error connecting to /fake/socket (Permission denied)', 'query-failed'],
    ['접속 거부', 'error connecting to /fake/socket (Connection refused)', 'query-failed'],
    ['그 밖의 실패', 'query failed: timeout', 'query-failed'],
    // 서버가 꺼지는 순간의 답이다. 이 문구만으로는 부재가 아니다 — 여기서는 몇 번을 물어도 같은 답이라 끝까지 조회 실패다.
    ['서버가 꺼지는 순간의 답이 이어짐', 'server exited unexpectedly', 'query-failed'],
  ];
  for (const [name, stderr, want] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksq-'));
    const record = {session: 'senior-fake', socket: 'isolated-fake', dir, askId: 'fixture', panePid: '123'};
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(record));
    const run = Object.assign(() => { throw new Error('키·종료 명령은 없어야 한다'); },
      {socket: record.socket, try: () => ({status: 1, stdout: '', stderr})});
    assert.deepEqual(confirmOwn(record, run), {own: false, why: want}, name);
    assert.deepEqual(killOwn(dir, {run}), {killed: false, why: want}, name);
    const after = readRecord(dir);
    if (want === 'no-session') assert.ok(after.endedAt, `${name}: 없는 세션은 끝난 것으로 적는다`);
    else assert.deepEqual([after.endedAt, after.killSkipped], [undefined, 'query-failed'], `${name}: 확인하지 못한 세션을 끝난 것으로 적지 않는다`);
    // 자리 수를 세는 목록 조회도 같다: 없다고 확정되면 0개, 그 밖의 실패는 0개로 꾸미지 않고 던진다.
    if (want === 'no-session' && name !== '세션 없음') assert.deepEqual(listSeniorSessions(run), [], name);
    if (want === 'query-failed') assert.throws(() => listSeniorSessions(run), /세션 목록 조회 실패/, name);
  }
});

test('세션 목록: 서버가 꺼지는 순간의 답이면 정해진 횟수만 다시 묻고 그 답을 따르며, 다른 실패는 다시 묻지 않고 던진다', () => {
  const EXITED = {status: 1, stdout: '', stderr: 'server exited unexpectedly\n'};
  const failed = stderr => ({status: 1, stdout: '', stderr});
  const NONE = failed('no server running on /fake/socket\n');
  const DENIED = failed('error connecting to /fake/socket (Permission denied)\n');
  // 답을 차례로 준다. 마지막 답은 되풀이한다. 반환: 목록 또는 던진 글, 그리고 물은 횟수.
  const ask = (...answers) => {
    const asked = [];
    const run = {try: args => { asked.push(args[0]); return answers[Math.min(asked.length, answers.length) - 1]; }};
    let got;
    try { got = listSeniorSessions(run); } catch (error) { got = error.message; }
    assert.ok(asked.every(name => name === 'list-sessions'), '목록 조회만 한다');
    return {got, asked: asked.length};
  };
  assert.deepEqual(ask(EXITED, NONE), {got: [], asked: 2}, '없다고 확정되면 0개');
  assert.deepEqual(ask(EXITED, EXITED, EXITED, NONE), {got: [], asked: 4}, '마지막 재조회에서 확정돼도 0개');
  // 다시 묻는 사이 새 서버가 떴으면 그 세션을 센다(문구를 부재로 읽으면 0개로 놓친다).
  assert.deepEqual(ask(EXITED, {status: 0, stdout: 'senior-new-1\t123\t/d\n', stderr: ''}),
    {got: [{name: 'senior-new-1', pid: '123', dir: '/d'}], asked: 2});
  const stuck = ask(EXITED);
  assert.match(stuck.got, /세션 목록 조회 실패: server exited unexpectedly/, '끝까지 확정되지 않으면 던진다');
  assert.equal(stuck.asked, 4, '다시 묻는 것은 3번까지다');
  assert.match(ask(EXITED, DENIED).got, /세션 목록 조회 실패: .*Permission denied/, '다시 물어 다른 실패가 오면 던진다');
  for (const [name, answer, want] of [
    ['접속 거부', failed('error connecting to /fake/socket (Connection refused)\n'), /Connection refused/],
    ['접속 권한 오류', DENIED, /Permission denied/],
    ['시간 초과', {status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: new Error('spawnSync tmux ETIMEDOUT')}, /ETIMEDOUT/],
    ['모르는 문구', failed('something new\n'), /something new/],
    ['다른 글에 섞인 문구', failed('warning: server exited unexpectedly?\n'), /warning/],
  ]) {
    const result = ask(answer);
    assert.match(String(result.got), want, name);
    assert.equal(result.asked, 1, `${name}: 다시 묻지 않는다`);
  }
});

test('세션 목록: 종료 코드 0·빈 답은 한 번 더 물어, 신호로 끊긴 조회를 세션 0개로 읽지 않는다', () => {
  const BLANK = {status: 0, signal: null, stdout: '', stderr: ''};
  const ONE = {status: 0, signal: null, stdout: 'senior-a-1\t123\t/d\n', stderr: ''};
  const failed = stderr => ({status: 1, stdout: '', stderr});
  const ask = (...answers) => {
    let asked = 0;
    const run = {try: () => answers[Math.min(asked++, answers.length - 1)]};
    let got;
    try { got = listSeniorSessions(run).map(row => row.name); } catch (error) { got = error.message; }
    return [got, asked];
  };
  assert.deepEqual(ask(BLANK, ONE), [['senior-a-1'], 2], '끊긴 답 뒤에 다시 물어 있는 세션을 센다');
  assert.deepEqual(ask(BLANK), [[], 2], '두 번 다 비면 정말 0개다');
  assert.deepEqual(ask(ONE), [['senior-a-1'], 1], '답이 있으면 다시 묻지 않는다');
  assert.deepEqual(ask(BLANK, failed('no server running on /fake/socket')), [[], 2]);
  assert.match(ask(BLANK, failed('error connecting to /fake/socket (Permission denied)'))[0], /조회 실패: .*Permission denied/);
  assert.deepEqual(ask(failed('server exited unexpectedly'), BLANK, ONE), [['senior-a-1'], 3], '서버 종료 답 뒤의 빈 답도 같다');
});

test('세션 목록(진짜 tmux): 조회가 TERM으로 끊겨 빈 답이 와도 있는 세션을 센다', {skip}, t => {
  const s = setup(t);
  s.run(['new-session', '-d', '-s', 'kept', 'exec sleep 60']);
  const pid = Number(s.run(['display-message', '-p', '#{pid}']));
  // 서버를 멈춘 채 조회에 TERM을 보내고 서버를 다시 잇는다. 셸이 조회의 종료 코드를 그대로 돌려준다.
  // 조회가 뜨기 전에 신호가 닿으면 다른 답이 오므로(느린 기계), 틈을 두 배씩 늘려 그 답을 받을 때까지 되풀이한다.
  const script = 'tmux -L "$0" list-sessions & c=$!; sleep "$2"; kill -TERM $c; kill -CONT "$1"; wait $c';
  let cut;
  for (let gapS = 0.3; gapS < 5 && !(cut?.status === 0 && cut.stdout === ''); gapS *= 2) {
    process.kill(pid, 'SIGSTOP');
    cut = spawnSync('/bin/sh', ['-c', script, s.run.socket, String(pid), String(gapS)], {encoding: 'utf8', timeout: 15_000});
  }
  assert.deepEqual([cut.status, cut.stdout], [0, ''], '끊긴 조회의 답은 정상 0개와 똑같은 빈 답이다');
  let asked = 0;
  const run = {try: args => (asked++ ? s.run.try(args) : cut)};
  assert.deepEqual([listSeniorSessions(run).map(row => row.name), asked], [['kept'], 2]);
});

// 진짜 tmux로 그 답을 만든다: 서버를 멈춰 세우고(SIGSTOP) 목록 조회를 걸어 둔 채 그 서버를 끝낸다(2026-12-24 격리 실측 20회 중 20회 그 답).
// 조회가 늦게 붙으면 곧바로 '서버 없음'을 받으므로, 그 답을 실제로 받을 때까지 몇 번 되풀이한다.
test('세션 목록(진짜 tmux): 조회하는 사이 서버가 꺼지면 던지지 않고 0개로 읽는다', {skip}, t => {
  const s = setup(t);
  const replies = [];
  const run = {try: args => { const result = s.run.try(args); replies.push(String(result.stderr).trim()); return result; }};
  const exited = () => replies.filter(text => text === 'server exited unexpectedly').length;
  // 끝내기까지의 틈은 바퀴마다 두 배다: 평소에는 첫 바퀴에 끝나고, 조회가 늦게 붙는 느린 기계에서는 뒤 바퀴가 기다려 준다.
  let rounds = 0;
  for (let gapS = 0.3; rounds < 5 && !exited(); gapS *= 2) {
    rounds += 1;
    s.run(['new-session', '-d', '-s', 'last', 'exec sleep 60']);
    const pid = s.run(['display-message', '-p', '#{pid}']).trim();
    assert.match(pid, /^\d+$/);
    process.kill(Number(pid), 'SIGSTOP');
    spawn('/bin/sh', ['-c', `sleep ${gapS}; kill -KILL ${pid}`], {stdio: 'ignore'});
    assert.deepEqual(listSeniorSessions(run), []);
  }
  t.diagnostic(`서버를 끝내며 묻기 ${rounds}바퀴, 받은 답: ${JSON.stringify(replies)}`);
  assert.ok(exited() > 0, `서버가 꺼지는 순간의 답을 받지 못했다: ${JSON.stringify(replies)}`);
});

// 2026-11-19 격리 소켓에서 관찰(tmux 3.6a): 서버는 살아 있는데 그 이름의 세션이 없으면 조회가 실패하지 않고 네 칸이 모두 빈 답을 준다.
// 세션을 남겨 두면 같은 소켓에 다른 세션이 늘 있어 이 답이 흔해진다.
test('세션 조회 분류(종료 코드 0인 답): 칸이 다 온 답의 이름이 다르면 세션 없음, 칸이 모자란 답(출력 없음 포함)은 조회 실패, 이름이 같으면 PID·식별값을 견준다', () => {
  const cases = [
    ['서버는 있고 세션이 없음(네 칸 모두 빔)', '\t\t\t\n', 'no-session'],
    ['다른 세션의 이름', 'senior-other\t123\tfixture\t{dir}\n', 'no-session'],
    ['출력 없음(신호를 받은 tmux 호출)', '', 'query-failed'],
    ['칸이 모자람', 'senior-fake\t123\n', 'query-failed'],
    ['이름은 같고 PID가 다름', 'senior-fake\t999\tfixture\t{dir}\n', 'pid-differs'],
    ['이름은 같고 식별값이 다름', 'senior-fake\t123\tother\t{dir}\n', 'generation-differs'],
  ];
  for (const [name, answer, want] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksz-'));
    const record = {session: 'senior-fake', socket: 'isolated-fake', dir, askId: 'fixture', panePid: '123'};
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(record));
    const asked = [];
    const run = Object.assign(() => { throw new Error('키 명령은 없어야 한다'); },
      {socket: record.socket, try: args => { asked.push(args[0]); return {status: 0, stdout: answer.replace('{dir}', dir), stderr: ''}; }});
    assert.deepEqual(confirmOwn(record, run), {own: false, why: want}, name);
    assert.deepEqual(killOwn(dir, {run}), {killed: false, why: want}, name);
    assert.ok(!asked.includes('kill-session'), `${name}: 끄지 않는다`);
    const after = readRecord(dir);
    if (want === 'no-session') assert.deepEqual([Boolean(after.endedAt), after.killSkipped], [true, undefined], `${name}: 없는 세션은 끝난 것으로만 적는다`);
    else assert.deepEqual([after.endedAt, after.killSkipped], [undefined, want], `${name}: 확인하지 못한 세션을 끝난 것으로 적지 않는다`);
  }
  // 네 칸이 모두 맞을 때만 자기 것이다.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksz-'));
  const record = {session: 'senior-fake', socket: 'isolated-fake', dir, askId: 'fixture', panePid: '123'};
  assert.deepEqual(confirmOwn(record, {socket: record.socket, try: () => ({status: 0, stdout: `senior-fake\t123\tfixture\t${dir}\n`, stderr: ''})}), {own: true});
});

test('TERM이 tmux 호출 도중에 오면(같은 프로세스 묶음이라 그 tmux 호출도 신호로 죽는다) 죽은 세션이 아니라 중단으로 읽는다', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'kst-'));
  const seat = {session: 'senior-fake', panePid: '123', line: ASK_LINE, out, marker: markerOf(TOKEN), deadlineAt: 10_000};
  const working = line => `› ${line}\n\n• Working (1s • esc to interrupt)\n\n› \n\n  fake low · ~/fake/out\n`;
  const deps = fake => ({run: fake.run, now: () => 1000, sleep: async () => {}, timing: FAST, spawn: noSleepSpawn});
  // 질문을 넣은 뒤 폴링 중: 살아 있는지 묻는 tmux 호출이 신호로 죽었다(종료 코드 없음, signal만 있음).
  const alive = scripted({afterEnter: working});
  const aliveTry = alive.run.try;
  alive.run.try = args => alive.keys.includes('Enter') && args[0] === 'display-message'
    ? {status: null, signal: 'SIGTERM', stdout: '', stderr: ''} : aliveTry(args);
  assert.deepEqual(await askSeat(seat, deps(alive)), {reason: 'interrupted', detail: 'SIGTERM'});
  // 화면을 읽는 tmux 호출이 신호로 죽었다.
  const killed = () => Object.assign(new Error('tmux capture-pane 실패'), {signal: 'SIGTERM'});
  const capture = scripted({afterEnter: () => { throw killed(); }});
  assert.deepEqual(await askSeat(seat, deps(capture)), {reason: 'interrupted', detail: 'SIGTERM'});
  // 대조: 신호 없이 세션이 사라졌으면 지금처럼 죽은 세션이다.
  const gone = scripted({afterEnter: working});
  const goneTry = gone.run.try;
  gone.run.try = args => gone.keys.includes('Enter') && args[0] === 'display-message'
    ? {status: 1, stdout: '', stderr: "can't find session: senior-fake"} : goneTry(args);
  assert.deepEqual(await askSeat(seat, deps(gone)), {reason: 'call-failed', detail: 'pane-dead'});
});

test('살아 있는지 묻는 조회가 한 번 빈 답으로 끝나도(TERM을 받은 tmux 클라이언트는 종료 코드 0·출력 없이 끝난다) 죽은 세션으로 단정하지 않는다', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ksr-'));
  const seat = {session: 'senior-fake', panePid: '123', line: ASK_LINE, out, marker: markerOf(TOKEN), deadlineAt: 10_000};
  fs.writeFileSync(path.join(out, 'result.txt'), `결론: 답\n${markerOf(TOKEN)}\n`);
  const working = (line, read) => read < 2 ? `› ${line}\n\n• Working (1s • esc to interrupt)\n\n› \n\n  fake low · ~/fake/out\n` : null;
  const deps = fake => ({run: fake.run, now: () => 1000, sleep: async () => {}, timing: FAST, spawn: noSleepSpawn});
  // 질문을 넣은 뒤 첫 조회 한 번만 빈 답이다: 다시 물으면 살아 있으므로 이어서 답을 받는다.
  const once = scripted({afterEnter: working});
  const onceTry = once.run.try;
  let blanks = 0;
  once.run.try = args => once.keys.includes('Enter') && args[0] === 'display-message' && blanks++ === 0
    ? {status: 0, signal: null, stdout: '', stderr: ''} : onceTry(args);
  assert.deepEqual(await askSeat(seat, deps(once)), {reason: 'ok', answer: '결론: 답'});
  assert.equal(blanks > 1, true, '빈 답 뒤에 다시 물었다');
  // 대조: 다시 물어도 빈 답이면 죽은 세션이다.
  const always = scripted({afterEnter: working});
  const alwaysTry = always.run.try;
  always.run.try = args => always.keys.includes('Enter') && args[0] === 'display-message'
    ? {status: 0, signal: null, stdout: '', stderr: ''} : alwaysTry(args);
  assert.deepEqual(await askSeat(seat, deps(always)), {reason: 'call-failed', detail: 'pane-dead'});
});
