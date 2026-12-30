import './helpers/isolated-home.mjs';
import test from 'node:test';
import {stopChild} from './helpers/child-cleanup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {briefMessage, briefSkipReason, briefStartedRole, hasAgyInputLine, isAiRunnerCommand, SECRETARY_BRIEF,
  sendBriefWithHoldRetry, briefRetryOptions, promoteBriefSender, latestStartOf, BRIEF_GENERATION_CHANGED, BRIEF_GENERATION_UNKNOWN} from '../src/start-brief.mjs';
import {lateAutopilotWanted, lateAutopilotFor} from '../src/commands/start.mjs';
import {failedResult, lateMessage} from '../src/autopilot-late.mjs';
import {runAdopt} from '../src/adopt.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

// 단위: 보낼지 말지의 판단과 본문.
test('isAiRunnerCommand: 등록 실행기만 true, sh·카단 도구·셸 연산은 false', () => {
  for (const cmd of ['claude', 'codex --model x', '/usr/bin/claude --effort low', 'env FOO=1 codex', 'FOO=1 claude', 'kadan-claude --model x'])
    assert.equal(isAiRunnerCommand(cmd), true, cmd);
  for (const cmd of ['sh', 'node /repo/src/cli.mjs dashboard', 'claude && rm x', 'bash -c "x"', '', undefined])
    assert.equal(isAiRunnerCommand(cmd), false, String(cmd));
});

test('briefSkipReason: 재사용·프로필 없음·--no-prompt·실행기 아님·같은 대화 이어 열기는 건너뛴다', () => {
  const base = {reusing: false, roleProfile: 'worker', noPrompt: false, cmd: 'claude --model x'};
  assert.equal(briefSkipReason(base), null);
  assert.equal(briefSkipReason({...base, reusing: true}), 'reusing');
  assert.equal(briefSkipReason({...base, roleProfile: undefined}), 'no-profile');
  assert.equal(briefSkipReason({...base, noPrompt: true}), 'no-prompt');
  assert.equal(briefSkipReason({...base, cmd: 'sh'}), 'not-ai-runner');
  assert.equal(briefSkipReason({...base, cmd: 'codex resume 0197aaaa-1111-4222-8333-444455556666'}), 'resume');
  // R2: env 앞붙임·kadan 래퍼·경로 붙은 실행기로 이어 열어도 같은 판정이다. 이어 열기를 알 수 없는 실행기는 보내지 않는다.
  for (const cmd of ['env A=B codex resume 0197aaaa-1111-4222-8333-444455556666', 'env -u X codex resume 0197aaaa-1111-4222-8333-444455556666',
    'kadan-codex resume 0197aaaa-1111-4222-8333-444455556666', '/usr/bin/env -u X /opt/bin/claude --resume abc', 'A=B kadan-claude --continue'])
    assert.equal(briefSkipReason({...base, cmd}), 'resume', cmd);
  assert.equal(briefSkipReason({...base, cmd: 'env A=B claude --model x'}), null);
  assert.equal(briefSkipReason({...base, cmd: 'omo --model x'}), 'resume-unknown');
  assert.equal(briefSkipReason({...base, cmd: 'codex fork 0197aaaa-1111-4222-8333-444455556666'}), null);
});

test('briefStartedRole: 보내기 직전 세대가 바뀌었거나 확인할 수 없으면 건너뛴다', () => {
  const base = {role: 'r', session: 'kadan-r', roleProfile: 'super', cmd: 'claude', reusing: false, sleep: () => {}, floor: {read: () => 'ready'}};
  const noSend = () => assert.fail('보내면 안 됨');
  const warns = [];
  assert.equal(briefStartedRole({...base, isCurrent: () => false, send: noSend, warn: l => warns.push(l)}), 'skipped:generation-changed');
  assert.match(warns[0], /첫 안내 건너뜀 — 세대가 바뀜/);
  // N1: 조회가 던지거나 값을 못 얻어도 던지지 않고 건너뛴다(start 종료 코드 0).
  for (const isCurrent of [() => null, () => undefined, () => { throw new Error('ROTTIE_INTERNAL: lookup unavailable'); }]) {
    const w = [];
    assert.equal(briefStartedRole({...base, isCurrent, send: noSend, warn: l => w.push(l)}), 'skipped:generation-unknown');
    assert.match(w[0], /첫 안내 건너뜀 — 세대 확인 실패/);
  }
  assert.equal(briefStartedRole({...base, isCurrent: () => true, send: () => ({bytes: 1, mailId: 'm'}), log: () => {}}), 'sent');
});

test('N2: 알려진 실행기여도 판단 불가·이어 열기 계열 명령은 새 대화로 보지 않고 보내지 않는다', () => {
  const base = {reusing: false, roleProfile: 'worker', noPrompt: false};
  for (const cmd of ['codex resume --last', 'codex --image shot.png resume old-id', 'codex --unknown-flag resume old-id', 'codex --unknown-flag',
    'codex resume', 'codex exec hi', 'codex "첫 프롬프트"', 'claude --resume', 'claude -r', 'claude --continue', 'claude -c', 'claude --unknown-flag',
    'claude --model x --', 'agy --continue', 'agy --unknown', 'devin --resume', 'devin -c', 'env A=B codex resume --last'])
    assert.notEqual(briefSkipReason({...base, cmd}), null, `${cmd} → 보내면 안 됨`);
  // 새 대화로 확실한 것: 실행기 이름만 또는 알려진 무해 옵션(과 값)만.
  for (const cmd of ['codex', 'claude', 'codex -p lite --model m -c model_reasoning_effort="high"', 'claude --model m --effort high --dangerously-skip-permissions',
    'agy --model m --dangerously-skip-permissions', 'devin --model m --permission-mode dangerous --respect-workspace-trust false', 'env A=B kadan-claude --model=m'])
    assert.equal(briefSkipReason({...base, cmd}), null, `${cmd} → 새 대화로 확실`);
});

test('briefMessage: 프로필별 스킬 이름이 들어가고 완성된 DONE 마커는 없다', () => {
  assert.equal(briefMessage({role: '비서', profile: 'secretary'}), SECRETARY_BRIEF);
  for (const [profile, skill] of [['super', 'kadan-super'], ['conductor', 'kadan-conductor']]) {
    const m = briefMessage({role: 'r1', profile});
    assert.match(m, new RegExp(`/${skill}`)); assert.match(m, /r1/);
  }
  for (const profile of ['worker', 'reviewer']) {
    const m = briefMessage({role: 'r1', profile});
    assert.match(m, /card-template/); assert.doesNotMatch(m, /kadan-(super|conductor|secretary)/);
  }
  for (const profile of ['super', 'conductor', 'worker', 'reviewer', 'secretary']) assert.doesNotMatch(briefMessage({role: 'r', profile}), /KADAN:DONE/);
});

test('briefStartedRole: 시간 초과·전송 실패는 던지지 않고 한 줄만 낸다', () => {
  const base = {role: 'r', session: 'kadan-r', roleProfile: 'super', cmd: 'claude', reusing: false, sleep: () => {}, tries: 3};
  const warns = [], logs = [];
  let n = 0;
  const moving = {read: () => `frame${n++}`};
  assert.equal(briefStartedRole({...base, floor: moving, send: () => assert.fail('보내면 안 됨'), warn: l => warns.push(l), log: l => logs.push(l)}), 'not-ready');
  assert.match(warns[0], /첫 안내 못 보냄.*\/kadan-super/);
  const still = {read: () => 'ready'};
  assert.equal(briefStartedRole({...base, floor: still, send: () => { throw new Error('입력 거절'); }, warn: l => warns.push(l)}), 'failed');
  assert.match(warns[1], /입력 거절/);
  assert.equal(briefStartedRole({...base, floor: still, send: () => ({bytes: 9, mailId: 'm'}), log: l => logs.push(l)}), 'sent');
  assert.match(logs[0], /첫 안내 전송됨/);
  assert.equal(briefStartedRole({...base, reusing: true, floor: still, send: () => assert.fail('재사용에는 보내면 안 됨')}), 'skipped:reusing');
});

// agy 첫 안내 시험의 고정 입력. 2026-11-24 관찰 화면(agy-trial-evidence c1·c3-sync)의 꼴이고 계정 줄은 가짜 값이다.
const AGY_HEAD = ['', '      ▄▀▀▄        Antigravity CLI 1.5.15', '     ▀▀▀▀▀▀       user@example.test (Example plan)',
  '    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (XHigh)', '   ▄▀▀    ▀▀▄     ~/work/example', '  ▄▀▀      ▀▀▄', ''];
const AGY_BAR = '─'.repeat(112);
const AGY_FOOT = [AGY_BAR, '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', AGY_BAR,
  '? for shortcuts                                                                             auto · Gemini 4 Neon · xhigh'];
const AGY_BANNER = ['', ' ┃ Introducing Gemini 4 Neon', ' ┃ Our best balance of intelligence, cost, and latency. Get building today with Neon.', ' ┃ esc to dismiss'];
const agyBannerScreen = [...AGY_HEAD, ...AGY_BANNER, ...AGY_FOOT].join('\n'); // c1 꼴: 배너 + 입력 상자
const agyReadyScreen = [...AGY_HEAD, ...AGY_FOOT].join('\n'); // 배너 없음 + 입력 상자
// c3-sync 꼴: 본문이 길고 생성 중 표시 아래에 빈 `>` 입력 줄과 바닥글이 있다. 본문에 `> ` 인용 줄이 섞여 있다.
const agyBusyScreen = ['  > 인용된 줄', '  수신 역할: r; 적용 프로필: worker', '⡿  Generating...', AGY_BAR, '>', AGY_BAR,
  'esc to cancel                                                                               auto · Gemini 4 Neon · xhigh'].join('\n');
// 입력 상자가 아직 없는 시작 중 화면: 로고만 있고(배너가 있어도 같다) 가로줄이 없다.
const agyStartingScreen = [...AGY_HEAD, ...AGY_BANNER].join('\n');
// 본문 인용만 있고 입력 상자가 없는 화면 · 입력 상자 아래에 줄이 여럿인 화면(완성 목록·선택 창).
const agyQuoteOnly = [...AGY_HEAD, '> 대화 본문의 인용', '  이어지는 글'].join('\n');
const agyMenuScreen = [...AGY_HEAD, ...AGY_FOOT, '/help   도움말', '/model  모델 바꾸기'].join('\n');

test('hasAgyInputLine: 화면 아래 입력 상자(가로줄 두 개 사이의 `>` 줄, 아래 바닥글 한 줄 이하)가 있을 때만 참이다 — 배너는 보지 않는다', () => {
  assert.equal(hasAgyInputLine(agyBannerScreen), true, '배너가 떠 있어도 입력 상자가 있으면 참');
  assert.equal(hasAgyInputLine(agyReadyScreen), true);
  assert.equal(hasAgyInputLine(agyBusyScreen), true);
  assert.equal(hasAgyInputLine(agyStartingScreen), false, '시작 중(입력 상자 없음)');
  assert.equal(hasAgyInputLine(agyQuoteOnly), false, '본문의 `> ` 인용은 입력 줄이 아니다');
  assert.equal(hasAgyInputLine(agyMenuScreen), false, '바닥글이 여러 줄이면(완성 목록·선택 창) 아니다');
  assert.equal(hasAgyInputLine([AGY_BAR, '그냥 글', AGY_BAR, '? for shortcuts'].join('\n')), false);
  assert.equal(hasAgyInputLine(''), false);
  assert.equal(hasAgyInputLine(undefined), false);
});

test('briefStartedRole: agy는 배너가 떠 있어도 입력 상자가 보이고 화면이 두 번 연속 같으면 바로 보낸다', () => {
  const base = {role: 'r', session: 'kadan-r', roleProfile: 'worker', cmd: 'agy', reusing: false, sleep: () => {}, tries: 10, log: () => {}};
  for (const [name, screen] of [['c1 꼴(배너+입력)', agyBannerScreen], ['c3-sync 꼴(배너 없음)', agyReadyScreen], ['생성 중 입력 줄', agyBusyScreen]]) {
    let reads = 0, sent = 0;
    assert.equal(briefStartedRole({...base, floor: {read: () => { reads++; return screen; }}, send: () => { sent++; return {bytes: 1, mailId: 'm'}; }}), 'sent', name);
    assert.equal(sent, 1, name);
    assert.equal(reads, 2, `${name}: 두 번째 읽기에서 보낸다`);
  }
  // env 앞붙임·경로가 붙은 agy 명령도 같은 판정이다.
  for (const cmd of ['/usr/local/bin/agy --model x', 'env A=B agy'])
    assert.equal(briefStartedRole({...base, cmd, floor: {read: () => agyBannerScreen}, send: () => ({bytes: 1, mailId: 'm'})}), 'sent', cmd);
});

test('briefStartedRole: agy 입력 줄이 아직 없으면 보내지 않고 기다리며, 나타난 화면이 두 번 연속 같을 때 보낸다. 끝까지 없으면 not-ready', () => {
  const base = {role: 'r', session: 'kadan-r', roleProfile: 'worker', cmd: 'agy', reusing: false, sleep: () => {}, tries: 10, log: () => {}};
  // (1) 시작 중 화면이 여러 번 같아도(기존 판정이면 '안정') 입력 상자가 나타날 때까지 보내지 않는다. 나타난 첫 화면에는 보내지 않는다.
  const frames = [agyStartingScreen, agyStartingScreen, agyStartingScreen, agyBannerScreen, agyBannerScreen];
  let reads = 0, sent = 0;
  assert.equal(briefStartedRole({...base, floor: {read: () => frames[Math.min(reads++, frames.length - 1)]},
    send: () => { sent++; assert.equal(reads, 5, '입력 상자가 나타난 화면을 두 번 본 뒤에 보낸다'); return {bytes: 1, mailId: 'm'}; }}), 'sent');
  assert.equal(sent, 1);
  // (2) 끝내 입력 줄이 없으면(시작 중·본문 인용·완성 목록) 보내지 않고 not-ready + 기존과 같은 경고. start는 성공으로 끝난다.
  for (const screen of [agyStartingScreen, agyQuoteOnly, agyMenuScreen]) {
    const warns = [];
    assert.equal(briefStartedRole({...base, floor: {read: () => screen}, send: () => assert.fail('입력 줄이 없는데 보냄'), warn: l => warns.push(l)}), 'not-ready');
    assert.match(warns[0], /첫 안내 못 보냄\(화면이 아직 준비되지 않음\)/);
  }
});

test('briefStartedRole: claude·codex는 같은 꼴의 화면이어도 기존 판정 그대로(안정이면 보낸다)', () => {
  for (const cmd of ['claude', 'codex --model x']) {
    let sent = 0;
    assert.equal(briefStartedRole({role: 'r', session: 'kadan-r', roleProfile: 'worker', cmd, reusing: false, sleep: () => {}, tries: 5,
      floor: {read: () => agyBannerScreen}, send: () => { sent++; return {bytes: 1, mailId: 'm'}; }, log: () => {}}), 'sent', cmd);
    assert.equal(sent, 1, cmd);
  }
});

// 격리 tmux: PATH 앞의 가짜 claude(한 번 그리고 기다린다)로 start를 실제로 돌린다. 실제 claude·codex는 띄우지 않는다.
function world(t, tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `kadan-brief-${tag}-`));
  const home = path.join(root, 'home'), bin = path.join(root, 'bin');
  fs.mkdirSync(home); fs.mkdirSync(bin);
  const fake = body => fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n${body}\n`, {mode: 0o755});
  fake('echo ready\nexec sleep 600');
  const socket = `kb${process.pid}${tag}`;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_FLOOR: 'tmux',
    KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off', KADAN_START_BRIEF_INTERVAL_MS: '100', KADAN_START_BRIEF_TRIES: '30'};
  delete env.KADAN_ROLE;
  const kadan = (...args) => spawnSync(process.execPath, [CLI, ...args], {env, encoding: 'utf8', timeout: 60000});
  const tmux = (...args) => spawnSync('tmux', ['-u', '-L', socket, ...args], {encoding: 'utf8'});
  t.after(() => tmux('kill-server'));
  const sends = () => readLedger(home).filter(e => e.kind === 'send');
  return {root, home, bin, fake, env, kadan, tmux, sends};
}
const hasTmux = () => spawnSync('tmux', ['-V']).status === 0;

// '새 세션 + --profile은 첫 안내 1건' 시험은 role-instructions-cli.test.mjs의 begin()으로 합쳤다(같은 5개 프로필 start를 두 번 하지 않으려고, 2026-11-20).
test('격리 tmux: 재사용 세션·--no-prompt·--cmd sh·프로필 없음은 0건', t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = world(t, 'n');
  assert.equal(w.kadan('start', 'a', '--hidden', '--profile', 'worker', '--cmd', 'claude', '--reason', 't', '--no-prompt').status, 0);
  assert.equal(w.sends().length, 0, '--no-prompt');
  const again = w.kadan('start', 'a', '--hidden', '--profile', 'worker');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /이미 살아 있음/);
  assert.equal(w.sends().length, 0, '재사용 세션은 소급 주입하지 않는다');
  assert.equal(w.kadan('start', 'b', '--hidden', '--profile', 'worker', '--cmd', 'sh', '--reason', 't').status, 0);
  assert.equal(w.sends().length, 0, '--cmd sh');
  assert.equal(w.kadan('start', 'c', '--hidden', '--cmd', 'claude').status, 0);
  assert.equal(w.sends().length, 0, '프로필 없음');
});

test('격리 tmux: 화면이 끝내 안정되지 않으면 start는 종료 코드 0, 한 줄 안내, 세션은 살아 있다', t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = world(t, 't');
  w.fake('i=0\nwhile true; do i=$((i+1)); echo "frame $i"; done');
  // 화면이 바뀌는 속도는 기계 부하에 달려 있다(굶은 프로세스는 같은 화면을 두 번 그려 '안정'으로 읽힌다).
  // 읽을 때마다 읽은 횟수가 화면에 찍히게 tmux 앞에 얇은 래퍼를 두어, 화면이 끝내 안정되지 않는 조건을 부하와 무관하게 만든다.
  const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], {encoding: 'utf8'}).stdout.trim();
  const counter = path.join(w.root, 'reads');
  fs.writeFileSync(path.join(w.bin, 'tmux'), `#!/bin/sh\ncase " $* " in *" capture-pane "*) echo x >> '${counter}'; '${realTmux}' "$@"; s=$?; wc -l < '${counter}'; exit $s;; esac\nexec '${realTmux}' "$@"\n`, {mode: 0o755});
  const r = w.kadan('start', 'slow', '--hidden', '--profile', 'super', '--cmd', 'claude', '--reason', 't');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /첫 안내 못 보냄.*\/kadan-super/);
  assert.equal(w.sends().length, 0);
  assert.equal(w.tmux('has-session', '-t', '=kadan-slow').status, 0, '세션을 닫지 않는다');
});

test('격리 tmux: kadan up은 새로 띄운 비서에 1건(이중 아님), 재실행·--no-prompt는 0건 더', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = world(t, 'u');
  const port = await new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const up = (...extra) => w.kadan('up', '--cmd', 'claude', '--port', String(port), '--hidden', ...extra);
  const first = up();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(w.sends().filter(e => e.role === '비서').length, 1);
  assert.equal(w.sends()[0].roleProfile, 'secretary');
  const second = up();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(w.sends().length, 1, '재사용한 비서에는 다시 보내지 않는다');
});

test('격리 tmux: kadan up --no-prompt는 새 비서에도 보내지 않는다', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = world(t, 'q');
  const port = await new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const quiet = w.kadan('up', '--cmd', 'claude', '--port', String(port), '--hidden', '--no-prompt');
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  assert.equal(w.tmux('has-session', '-t', '=kadan-비서').status, 0);
  assert.equal(w.sends().length, 0);
});

test('격리 tmux: 화면을 기다리는 동안 세션이 다른 세대로 바뀌면 옛 start는 보내지 않고 종료 코드 0', async t => {
  if (!hasTmux()) return t.skip('tmux 없음');
  const w = world(t, 'g');
  w.env.KADAN_START_BRIEF_INTERVAL_MS = '1500';
  const child = spawn(process.execPath, [CLI, 'start', 'swap', '--hidden', '--profile', 'worker', '--cmd', 'claude', '--reason', 't'], {env: w.env});
  t.after(() => stopChild(child));
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
  const done = new Promise(res => child.on('close', res));
  // 부하가 큰 기계에서는 자식이 세션을 만들기까지 3초를 넘길 수 있다 → 시계가 아니라 '시작됨' 출력을 기다리고, 상한은 넉넉히 둔다.
  for (let i = 0; i < 600 && !stdout.includes('시작됨'); i++) await new Promise(r => setTimeout(r, 50));
  assert.match(stdout, /시작됨/, `30초 안에 start가 시작됨을 출력하지 않음\nstdout: ${stdout}\nstderr: ${stderr}`);
  // 화면 대기 중에 세션을 닫고 같은 이름으로 새 세대를 띄운다(새 세대는 안내 없이).
  assert.equal(w.tmux('kill-session', '-t', '=kadan-swap').status, 0);
  const second = w.kadan('start', 'swap', '--hidden', '--profile', 'worker', '--cmd', 'claude', '--reason', 't', '--no-prompt');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(await done, 0, stdout + stderr);
  assert.match(stderr, /첫 안내 건너뜀 — 세대가 바뀜/);
  assert.equal(w.sends().length, 0, '바뀐 세대에 안내가 들어가면 안 된다');
  assert.equal(w.tmux('has-session', '-t', '=kadan-swap').status, 0);
});

// ---- 첫 안내 '사람 최근 입력' 보류 → 보호 시간 뒤 제한 재시도 (2026-12-11) ----
// 가짜 시계: sleep이 시계를 앞으로 민다. 실제로 기다리지 않는다.
function clock() { let t = 0; return {now: () => t, sleep: ms => { t += ms; }, at: () => t}; }
const held = (extra = {}) => Object.assign(new Error('전송 보류: 사람이 이 창에서 최근 입력함'), {code: 'KADAN_HUMAN_ACTIVE', delivery: 'not-sent', ...extra});
const holdThen = (failures, receipt = {bytes: 1, mailId: 'm'}) => {
  const calls = [];
  return {calls, send: () => { calls.push(1); if (calls.length <= failures) throw held(); return receipt; }};
};

test('보류 재시도: 바닥 확인이 풀릴 때까지 send를 다시 부르지 않고, 풀린 뒤 1번 보낸다', () => {
  const c = clock(), s = holdThen(1), idleCalls = [];
  let activeUntil = 9_000; // 9초까지 사람 입력이 남아 있다
  const floor = {assertHumanIdle: (session, options) => { idleCalls.push([session, options, c.at()]); if (c.at() < activeUntil) throw held(); }};
  const receipt = sendBriefWithHoldRetry({send: s.send, session: 'kadan-r', floor, roleProfile: 'worker', isCurrent: () => true, now: c.now, sleep: c.sleep});
  assert.equal(receipt.mailId, 'm');
  assert.equal(s.calls.length, 2, '처음 1번 + 풀린 뒤 1번(기다리는 동안 send-failed를 쌓지 않는다)');
  assert.deepEqual(idleCalls[0].slice(0, 2), ['kadan-r', {humanIdleMs: 30_000}], '받는 역할의 보호 시간(일반 30초)을 그대로 넘긴다');
  assert.equal(idleCalls.at(-1)[2], 10_000, '2초 간격으로 확인해 풀린 첫 확인에서 보낸다');
});

test('보류 재시도: 진짜 사람 입력이 계속되면 상한(보호 시간 + 5초)까지 기다린 뒤 보류 오류 그대로 끝낸다(강제 전송 없음)', () => {
  for (const [profile, idle] of [['worker', 30_000], ['conductor', 30_000], ['super', 120_000]]) {
    const c = clock(), s = holdThen(99), seen = new Set();
    const floor = {assertHumanIdle: (_s, options) => { seen.add(options.humanIdleMs); throw held(); }};
    assert.throws(() => sendBriefWithHoldRetry({send: s.send, session: 'x', floor, roleProfile: profile, isCurrent: () => true, now: c.now, sleep: c.sleep}),
      e => e.code === 'KADAN_HUMAN_ACTIVE' && e.delivery === 'not-sent', profile);
    assert.equal(s.calls.length, 1, `${profile}: 처음 1번만 보낸다`);
    assert.deepEqual([...seen], [idle], `${profile}: 보호 시간 ${idle}`);
    assert.equal(c.at(), idle + 5_000, `${profile}: 상한까지만 기다린다`);
  }
});

test('보류 재시도: 슈퍼감독은 2분 보호가 지나기 전에는 보내지 않는다', () => {
  const c = clock(), s = holdThen(1);
  const floor = {assertHumanIdle: (_s, {humanIdleMs}) => { if (c.at() < humanIdleMs) throw held(); }};
  sendBriefWithHoldRetry({send: s.send, session: 'x', floor, roleProfile: 'super', isCurrent: () => true, now: c.now, sleep: c.sleep});
  assert.equal(s.calls.length, 2);
  assert.equal(c.at(), 120_000, '2분이 지난 뒤에야 다시 보냈다');
});

test('KDN-TODO-557: 대기 상한을 120초 아래로 줄이면 슈퍼감독 첫 안내는 늦는 것이 아니라 아예 가지 않는다', () => {
  for (const [budget, sends] of [[undefined, 2], [115_000, 1]]) {
    const c = clock(), s = holdThen(1);
    const floor = {assertHumanIdle: (_s, {humanIdleMs}) => { if (c.at() < humanIdleMs) throw held(); }};
    const run = () => sendBriefWithHoldRetry({send: s.send, session: 'x', floor, roleProfile: 'super', isCurrent: () => true,
      now: c.now, sleep: c.sleep, retryBudgetMs: budget});
    if (sends === 2) assert.equal(run().mailId, 'm'); else assert.throws(run, e => e.code === 'KADAN_HUMAN_ACTIVE');
    assert.equal(s.calls.length, sends, `상한 ${budget ?? '기본'}`);
  }
});

test('KDN-TODO-557: 보류 안내는 부른 쪽 시간 제한과 끊겼을 때 할 일을 기다리기 전에 알린다', () => {
  for (const [profile, seconds] of [['super', 125], ['worker', 35]]) {
    const c = clock(), s = holdThen(1), warns = [];
    const floor = {assertHumanIdle: (_s, {humanIdleMs}) => { if (c.at() < humanIdleMs) throw held(); }};
    sendBriefWithHoldRetry({send: s.send, session: 'x', floor, roleProfile: profile, isCurrent: () => true, now: c.now,
      sleep: ms => { assert.equal(warns.length, 1, '기다리기 전에 알린다'); c.sleep(ms); }, warn: line => warns.push(line)});
    assert.match(warns[0], new RegExp(`최대 ${seconds}초`));
    assert.match(warns[0], /부른 쪽 시간 제한.*끊기면 전송 전에 멈춘 것이 확인될 때만 kadan send.*불명확하면 다시 보내지 않는다/);
  }
});

test('보류 재시도: 다시 보내지 않는 오류 — 본문이 붙었을 수 있음(unknown·Enter 보류)과 보류 외 코드', () => {
  const cases = [held({delivery: 'unknown'}), held({delivery: 'unknown', enterWithheld: true}), held({enterWithheld: true}), held({delivery: undefined}),
    ...['KADAN_HUMAN_ACTIVITY_UNKNOWN', 'KADAN_TRUST_PROMPT', 'KADAN_QUESTION_DIALOG', 'KADAN_PANE_IN_MODE', 'KADAN_PID_MISMATCH']
      .map(code => held({code})), new Error('코드 없음')];
  for (const error of cases) {
    const c = clock(); let calls = 0;
    const floor = {assertHumanIdle: () => assert.fail('기다리면 안 된다')};
    assert.throws(() => sendBriefWithHoldRetry({send: () => { calls += 1; throw error; }, session: 'x', floor, roleProfile: 'worker',
      isCurrent: () => true, now: c.now, sleep: c.sleep}), e => e === error, `${error.code}/${error.delivery}`);
    assert.equal(calls, 1, `${error.code}/${error.delivery}: 다시 보내지 않는다`);
    assert.equal(c.at(), 0);
  }
});

test('보류 재시도: 기다리는 동안 입력 시각 미확인이면 실패 닫힘으로 바로 멈춘다', () => {
  const c = clock(), s = holdThen(1);
  const unknown = Object.assign(new Error('사람 입력 시각 미확인'), {code: 'KADAN_HUMAN_ACTIVITY_UNKNOWN'});
  const floor = {assertHumanIdle: () => { throw unknown; }};
  assert.throws(() => sendBriefWithHoldRetry({send: s.send, session: 'x', floor, roleProfile: 'worker', isCurrent: () => true, now: c.now, sleep: c.sleep}), e => e === unknown);
  assert.equal(s.calls.length, 1);
});

test('보류 재시도: 기다리는 동안·보내기 직전 세대가 바뀌거나 확인할 수 없으면 새 세대에 보내지 않는다', () => {
  for (const [isCurrentAt, code] of [
    [() => false, BRIEF_GENERATION_CHANGED], [() => null, BRIEF_GENERATION_UNKNOWN], [() => { throw new Error('조회 실패'); }, BRIEF_GENERATION_UNKNOWN]]) {
    const c = clock(), s = holdThen(1);
    assert.throws(() => sendBriefWithHoldRetry({send: s.send, session: 'x', floor: {assertHumanIdle: () => {}}, roleProfile: 'worker',
      isCurrent: isCurrentAt, now: c.now, sleep: c.sleep}), e => e.code === code && e.delivery === 'not-sent' && e.heldBy === 'KADAN_HUMAN_ACTIVE');
    assert.equal(s.calls.length, 1, code);
  }
  // 대기 뒤 확인은 통과했지만 보내기 직전(beforeRetry 뒤) 바뀐 경우도 보내지 않는다.
  const c = clock(), s = holdThen(1); let checks = 0;
  assert.throws(() => sendBriefWithHoldRetry({send: s.send, session: 'x', floor: {assertHumanIdle: () => {}}, roleProfile: 'worker',
    isCurrent: () => ++checks < 2, now: c.now, sleep: c.sleep}), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(s.calls.length, 1);
});

test('보류 재시도: 사람 입력 확인이 없는 바닥(herdr·모의)은 상한을 나눈 간격으로 최대 2번 다시 보낸다', () => {
  const c = clock(), stamps = [];
  const always = () => { stamps.push(c.at()); throw held(); };
  assert.throws(() => sendBriefWithHoldRetry({send: always, session: 'x', floor: {}, roleProfile: 'worker', isCurrent: () => true, now: c.now, sleep: c.sleep}),
    e => e.code === 'KADAN_HUMAN_ACTIVE');
  assert.deepEqual(stamps, [0, 17_500, 35_000], '처음 + 2번, 상한 35초 안');
  const c2 = clock(), s = holdThen(1);
  assert.equal(sendBriefWithHoldRetry({send: s.send, session: 'x', floor: {}, roleProfile: 'worker', isCurrent: () => true, now: c2.now, sleep: c2.sleep}).mailId, 'm');
  assert.equal(s.calls.length, 2);
});

test('보류 재시도: 환경변수는 대기 상한·간격만 바꾸고 비었거나 숫자가 아니면 기본값이다', () => {
  assert.deepEqual(briefRetryOptions({}), {retryBudgetMs: undefined, retryPollMs: undefined});
  assert.deepEqual(briefRetryOptions({KADAN_START_BRIEF_RETRY_BUDGET_MS: '', KADAN_START_BRIEF_RETRY_POLL_MS: 'x'}), {retryBudgetMs: undefined, retryPollMs: undefined});
  assert.deepEqual(briefRetryOptions({KADAN_START_BRIEF_RETRY_BUDGET_MS: '0', KADAN_START_BRIEF_RETRY_POLL_MS: '200'}), {retryBudgetMs: 0, retryPollMs: 200});
  // 상한 0이면 다시 보내지 않는다(끄기).
  const c = clock(), s = holdThen(1);
  assert.throws(() => sendBriefWithHoldRetry({send: s.send, session: 'x', floor: {assertHumanIdle: () => {}}, roleProfile: 'worker', isCurrent: () => true,
    now: c.now, sleep: c.sleep, retryBudgetMs: 0}), e => e.code === 'KADAN_HUMAN_ACTIVE');
  assert.equal(s.calls.length, 1);
});

test('briefStartedRole(start 경로): 보류 → 풀린 뒤 sent, Autopilot wanted는 다시 보기 직전 재확인·onSent 1번', () => {
  const c = clock(), base = {role: 'r', session: 'kadan-r', roleProfile: 'super', cmd: 'claude', reusing: false, sleep: c.sleep, now: c.now,
    floor: {read: () => 'ready', assertHumanIdle: () => {}}, isCurrent: () => true, log: () => {}, warn: () => {}};
  const messages = [], sent = [], failed = [];
  let wantedCalls = 0;
  const send = ({message}) => { messages.push(message); if (messages.length === 1) throw held(); return {bytes: 1, mailId: 'm2'}; };
  const r = briefStartedRole({...base, send, autopilot: '켜짐 안내', wanted: () => ++wantedCalls === 1,
    onSent: receipt => sent.push(receipt), onFailed: error => failed.push(error)});
  assert.equal(r, 'sent');
  assert.equal(wantedCalls, 2, '처음 + 다시 보내기 직전');
  assert.match(messages[0], /켜짐 안내/);
  assert.doesNotMatch(messages[1], /켜짐 안내/, '그 사이 이미 받았으면 다시 붙이지 않는다');
  assert.deepEqual([sent.length, failed.length], [0, 0], '붙이지 않은 안내는 전달 기록도 하지 않는다');
  // 계속 붙일 때는 성공 뒤 onSent 1번.
  const c2 = clock(), sent2 = [];
  let n = 0;
  assert.equal(briefStartedRole({...base, now: c2.now, sleep: c2.sleep, autopilot: '켜짐 안내', wanted: () => true, onSent: x => sent2.push(x),
    onFailed: () => assert.fail('실패 아님'), send: () => { if (++n === 1) throw held(); return {bytes: 1, mailId: 'm3'}; }}), 'sent');
  assert.deepEqual(sent2.map(x => x.mailId), ['m3']);
});

test('briefStartedRole(start 경로): 끝까지 보류면 failed·onFailed 1번, 대기 중 세대가 바뀌면 skipped:generation-changed', () => {
  const c = clock(), failed = [], warns = [];
  let sends = 0;
  const base = {role: 'r', session: 'kadan-r', roleProfile: 'worker', cmd: 'claude', reusing: false, sleep: c.sleep, now: c.now,
    log: () => {}, warn: l => warns.push(l), autopilot: 'a', wanted: () => true, onSent: () => assert.fail('보내지 않았다'), onFailed: e => failed.push(e)};
  assert.equal(briefStartedRole({...base, floor: {read: () => 'ready', assertHumanIdle: () => { throw held(); }}, isCurrent: () => true,
    send: () => { sends += 1; throw held(); }}), 'failed');
  assert.equal(sends, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].code, 'KADAN_HUMAN_ACTIVE');
  assert.ok(warns.some(l => /첫 안내 보류\(사람 최근 입력\)/.test(l)));
  assert.ok(warns.some(l => /첫 안내 못 보냄/.test(l)));
  const c2 = clock(), failed2 = []; let checks = 0, sends2 = 0;
  assert.equal(briefStartedRole({...base, now: c2.now, sleep: c2.sleep, onFailed: e => failed2.push(e),
    floor: {read: () => 'ready', assertHumanIdle: () => {}}, isCurrent: () => ++checks === 1,
    send: () => { sends2 += 1; throw held(); }}), 'skipped:generation-changed');
  assert.equal(sends2, 1, '바뀐 세대에는 보내지 않는다');
  assert.equal(failed2.length, 1);
});

test('promoteBriefSender(promote 경로): cmdStart 직후 고정한 세대에만 보류 뒤 다시 보내고, 끝까지 보류·세대 변경은 던진다', () => {
  const starts = {'kadan-p': {kind: 'start', session: 'kadan-p', panePid: '41', rottieTerminalId: 'T1'}};
  let pid = '41';
  const floor = {alive: () => true, pid: () => pid, assertHumanIdle: () => {}};
  const calls = [];
  const make = (fail, clockSet = clock()) => promoteBriefSender({floor, lastStart: s => starts[s] ?? null, log: () => {}, warn: () => {},
    retry: {now: clockSet.now, sleep: clockSet.sleep},
    sendGuarded: args => { calls.push(args); if (fail(calls.length)) throw held(); return {bytes: 2, mailId: 'p1'}; }});
  const ok = make(n => n === 1);
  ok.pin('kadan-p');
  assert.equal(ok.send({role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'}).mailId, 'p1');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(a => a.recordedPid === '41' && a.roleProfile === 'conductor'));
  calls.length = 0;
  assert.throws(() => make(() => true).send({role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'}),
    e => e.code === 'KADAN_HUMAN_ACTIVE', '끝까지 보류면 오류 그대로(성공으로 오보하지 않음)');
  calls.length = 0;
  const swap = make(n => { if (n === 1) { pid = '99'; return true; } return false; });
  swap.pin('kadan-p');
  assert.throws(() => swap.send({role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'}), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(calls.length, 1, '새 세대(PID 99)에는 보내지 않는다');
  pid = '41';
  // 로티 터미널이 바뀐 start가 원장에 새로 잡혀도 옛 세대로 본다.
  calls.length = 0;
  const tab = make(n => { if (n === 1) { starts['kadan-p'] = {...starts['kadan-p'], rottieTerminalId: 'T2'}; return true; } return false; });
  starts['kadan-p'] = {kind: 'start', session: 'kadan-p', panePid: '41', rottieTerminalId: 'T1'};
  tab.pin('kadan-p');
  assert.throws(() => tab.send({role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'}), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(calls.length, 1);
});

test('latestStartOf: 세션 수명 구간만 좁게 읽어 마지막 start를 고르고, 판단 못 하면 전체 읽기로 넘어간다', () => {
  const start = {kind: 'start', session: 's', panePid: '7'};
  const full = () => ({kind: 'start', session: 's', panePid: 'full'});
  assert.equal(latestStartOf('s', {narrow: () => [start, {kind: 'window', session: 's'}], full: () => assert.fail('전체 읽기 안 함')}), start);
  assert.equal(latestStartOf('s', {narrow: () => null, full}).panePid, 'full');
  assert.equal(latestStartOf('s', {narrow: () => [{kind: 'stop', session: 's'}], full}).panePid, 'full');
});

// ---- 1라운드 검수 지적 반영 (exec-5191cd90) ----
test('b4e7c078-1: 보류 대기 중 Autopilot이 꺼지거나·만료되거나·새로 켜지면 재전송에 옛 켜짐 지시를 붙이지 않고 전달 콜백도 부르지 않는다', () => {
  const on = {kind: 'autopilot', phase: 'on', t: '2026-12-11T00:00:00.000Z', text: 'x'};
  const NOW = Date.parse('2026-12-11T01:00:00Z');
  assert.equal(lateAutopilotWanted([on], on, 'r', NOW), true, '같은 켜짐·아직 안 받음');
  assert.equal(lateAutopilotWanted([on, {kind: 'autopilot-delivery', onAt: on.t, role: 'r', delivery: 'ok'}], on, 'r', NOW), false, '이미 받음');
  const changes = {
    off: [on, {kind: 'autopilot', phase: 'off', t: '2026-12-11T00:30:00.000Z'}],
    expired: [{...on, until: '2026-12-11T00:10:00.000Z'}],
    newOn: [on, {kind: 'autopilot', phase: 'on', t: '2026-12-11T00:40:00.000Z', text: 'y'}],
  };
  for (const [name, later] of Object.entries(changes)) {
    const lateOn = later[0];
    assert.equal(lateAutopilotWanted(later, lateOn, 'r', NOW), false, name);
    // 처음엔 켜져 있고(00:05), 첫 전송이 보류된 뒤 원장·시각이 바뀐다(01:00).
    let entries = [lateOn], at = Date.parse('2026-12-11T00:05:00Z');
    const c = clock(), messages = [], calls = [];
    const r = briefStartedRole({role: 'r', session: 'kadan-r', roleProfile: 'super', cmd: 'claude', reusing: false, sleep: c.sleep, now: c.now,
      floor: {read: () => 'ready', assertHumanIdle: () => {}}, isCurrent: () => true, log: () => {}, warn: () => {},
      autopilot: '켜짐 안내', wanted: () => lateAutopilotWanted(entries, lateOn, 'r', at),
      onSent: () => calls.push('sent'), onFailed: () => calls.push('failed'),
      send: ({message}) => { messages.push(message); if (messages.length === 1) { entries = later; at = NOW; throw held(); } return {bytes: 1, mailId: 'm'}; }});
    assert.equal(r, 'sent', name);
    assert.match(messages[0], /켜짐 안내/, name);
    assert.doesNotMatch(messages[1], /켜짐 안내/, `${name}: 재전송에 옛 지시 없음`);
    assert.deepEqual(calls, [], `${name}: onSent·onFailed 안 부름`);
  }
});

test('b4e7c078-2: 대기(sleep) 중 마감을 넘기면 보내지 않고 보류로 끝내며, 정확히 마감 시각이면 보낸다', () => {
  const run = jump => {
    let t = 0, sends = 0;
    const result = (() => {
      try {
        return sendBriefWithHoldRetry({send: () => { sends += 1; if (sends === 1) throw held(); return {bytes: 1, mailId: 'm'}; },
          session: 'x', floor: {assertHumanIdle: () => {}}, roleProfile: 'worker', isCurrent: () => true,
          retryBudgetMs: 100, retryPollMs: 100, now: () => t, sleep: ms => { t += ms + jump; }});
      } catch (error) { return error; }
    })();
    return {result, sends, t};
  };
  const slept = run(60_000);
  assert.equal(slept.result.code, 'KADAN_HUMAN_ACTIVE', 'Mac 잠자기로 60초 넘게 지남 → 보류 그대로');
  assert.equal(slept.sends, 1, '오래된 첫 안내를 보내지 않는다');
  const exact = run(0);
  assert.equal(exact.result.mailId, 'm', '정확히 마감(100ms)이면 보낸다');
  assert.equal(exact.t, 100);
  // beforeRetry(원장 읽기 등) 동안 마감을 넘긴 경우도 보내지 않는다.
  let t = 0, sends = 0;
  assert.throws(() => sendBriefWithHoldRetry({send: () => { sends += 1; throw held(); }, session: 'x', floor: {assertHumanIdle: () => {}},
    roleProfile: 'worker', isCurrent: () => true, retryBudgetMs: 100, retryPollMs: 50, now: () => t, sleep: ms => { t += ms; },
    beforeRetry: () => { t += 1_000; }}), e => e.code === 'KADAN_HUMAN_ACTIVE');
  assert.equal(sends, 1);
});

test('b4e7c078-3: promote 첫 전송 전에 창이 바뀌었거나 고정 PID가 없으면 sendGuarded를 한 번도 부르지 않는다', () => {
  const floor = {alive: () => true, pid: () => '41', assertHumanIdle: () => {}};
  let starts, calls;
  const make = () => promoteBriefSender({floor, lastStart: s => starts[s] ?? null, log: () => {}, warn: () => {},
    sendGuarded: () => { calls += 1; return {bytes: 1, mailId: 'm'}; }});
  const msg = {role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'};
  // pin 뒤 화면 안정 대기 중 로티 창만 바뀜(PID 그대로).
  starts = {'kadan-p': {kind: 'start', session: 'kadan-p', panePid: '41', rottieTerminalId: 'T1'}}; calls = 0;
  const tab = make(); tab.pin('kadan-p');
  starts['kadan-p'] = {...starts['kadan-p'], rottieTerminalId: 'T2'};
  assert.throws(() => tab.send(msg), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(calls, 0);
  // 고정할 start가 없음(pinned=null).
  starts = {}; calls = 0;
  const none = make(); none.pin('kadan-p');
  assert.throws(() => none.send(msg), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(calls, 0);
  // 고정 start에 PID 칸이 없음.
  starts = {'kadan-p': {kind: 'start', session: 'kadan-p'}}; calls = 0;
  const nopid = make(); nopid.pin('kadan-p');
  assert.throws(() => nopid.send(msg), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(calls, 0);
});

test('b4e7c078-4: 직접 주입한 NaN·무한 예산·횟수·시계여도 반복 없이 보류로 끝난다', () => {
  const cases = [{retryBudgetMs: NaN}, {retryBudgetMs: Infinity}, {retryBudgetMs: -1}, {retryBudgetMs: 0}, {maxSendRetries: NaN},
    {maxSendRetries: -1}, {maxSendRetries: Infinity}, {now: () => NaN}];
  for (const extra of cases) {
    let sends = 0, checks = 0, sleeps = 0;
    assert.throws(() => sendBriefWithHoldRetry({send: () => { sends += 1; throw held(); }, session: 'x', roleProfile: 'worker', isCurrent: () => true,
      floor: {assertHumanIdle: () => { if (++checks > 3) assert.fail('반복이 끝나지 않음'); throw held(); }},
      now: () => 0, sleep: () => { sleeps += 1; }, ...extra}), e => e.code === 'KADAN_HUMAN_ACTIVE', JSON.stringify(extra));
    assert.equal(sends, 1, JSON.stringify(extra));
    assert.equal(checks, 0, `${JSON.stringify(extra)}: 대기 없이 바로 끝`);
  }
  // 이상한 간격·보호 시간은 기본값으로 바뀐다(2초 간격, 30초 보호 + 5초 상한).
  const c = clock(), seen = [];
  assert.throws(() => sendBriefWithHoldRetry({send: () => { throw held(); }, session: 'x', roleProfile: 'worker', isCurrent: () => true,
    floor: {assertHumanIdle: (_s, o) => { seen.push([c.at(), o.humanIdleMs]); throw held(); }}, retryPollMs: NaN, humanIdleMs: -5,
    now: c.now, sleep: c.sleep}));
  assert.deepEqual(seen[0], [2_000, 30_000]);
  assert.equal(c.at(), 35_000);
});

test('475b7aad-1: promote의 start 콜백은 cmdStart에 no-prompt를 넘기고 그 직후 세대를 고정한다', () => {
  const order = [];
  const starts = {'kadan-p': {kind: 'start', session: 'kadan-p', panePid: '41'}};
  const brief = promoteBriefSender({floor: {alive: () => true, pid: () => '41'}, lastStart: s => { order.push(`pin:${s}`); return starts[s]; },
    log: () => {}, warn: () => {}, sendGuarded: args => { order.push(`send:${args.recordedPid}`); return {bytes: 1, mailId: 'm'}; }});
  const seenFlags = [];
  const start = brief.startWith((argv, flags) => { seenFlags.push(flags); order.push(`start:${argv[0]}`); return {ok: 1}; }, role => `kadan-${role}`);
  assert.deepEqual(start(['p'], {cmd: 'claude --resume x --fork-session', profile: 'conductor'}), {ok: 1});
  assert.deepEqual(seenFlags, [{cmd: 'claude --resume x --fork-session', profile: 'conductor', 'no-prompt': true}],
    'cmdStart 안의 일반 첫 안내(briefStartedRole)는 no-prompt로 건너뛴다');
  brief.send({role: 'p', session: 'kadan-p', message: '안내', roleProfile: 'conductor'});
  assert.deepEqual(order.slice(0, 2), ['start:p', 'pin:kadan-p'], 'cmdStart 직후 고정');
  assert.ok(order.includes('send:41'));
  // cmdStart의 실제 판단: no-prompt면 fork 승격 명령도 일반 첫 안내를 건너뛴다.
  for (const cmd of ['claude --resume abc --fork-session --model x', 'codex fork 0197aaaa-1111-4222-8333-444455556666']) {
    assert.equal(briefSkipReason({reusing: false, roleProfile: 'conductor', noPrompt: false, cmd}), null, `${cmd}: no-prompt 없으면 보냈다`);
    assert.equal(briefSkipReason({reusing: false, roleProfile: 'conductor', noPrompt: seenFlags[0]['no-prompt'] === true, cmd}), 'no-prompt', cmd);
  }
});

test('475b7aad-2: 대기 중 사람 입력 확인이 delivery 없는 다른 오류를 던지면 not-sent로 채워 onFailed·failedResult에 넘긴다', () => {
  const c = clock(), failed = [];
  const unknown = Object.assign(new Error('사람 입력 시각 미확인'), {code: 'KADAN_HUMAN_ACTIVITY_UNKNOWN'});
  let sends = 0;
  assert.equal(briefStartedRole({role: 'r', session: 'kadan-r', roleProfile: 'super', cmd: 'claude', reusing: false, sleep: c.sleep, now: c.now,
    floor: {read: () => 'ready', assertHumanIdle: () => { throw unknown; }}, isCurrent: () => true, log: () => {}, warn: () => {},
    autopilot: 'a', wanted: () => true, onSent: () => assert.fail('보내지 않았다'), onFailed: e => failed.push(e),
    send: () => { sends += 1; throw held(); }}), 'failed');
  assert.equal(sends, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0], unknown);
  assert.equal(failed[0].delivery, 'not-sent');
  assert.deepEqual(failedResult(failed[0]), {ok: false, delivery: 'not-sent'});
  // 이미 delivery가 있으면 덮어쓰지 않는다.
  const tagged = Object.assign(new Error('x'), {code: 'KADAN_HUMAN_ACTIVITY_UNKNOWN', delivery: 'unknown'});
  const c2 = clock();
  assert.throws(() => sendBriefWithHoldRetry({send: () => { throw held(); }, session: 'x', roleProfile: 'worker', isCurrent: () => true,
    floor: {assertHumanIdle: () => { throw tagged; }}, now: c2.now, sleep: c2.sleep}), e => e === tagged && e.delivery === 'unknown');
});

// ---- 2라운드 검수 지적 반영 (exec-b8e25dd7) ----
test('ac590f63-1: 보내기 직전 세대 확인 중 마감을 넘기면 보내지 않고, 정확히 마감 시각이면 보낸다', () => {
  const run = jump => {
    let t = 0, sends = 0, checks = 0;
    let result;
    try {
      result = sendBriefWithHoldRetry({send: () => { sends += 1; if (sends === 1) throw held(); return {bytes: 1, mailId: 'm'}; },
        session: 'x', floor: {assertHumanIdle: () => {}}, roleProfile: 'worker', retryBudgetMs: 100, retryPollMs: 100,
        // 대기 뒤 확인(1번째)은 그대로, 보내기 직전 확인(2번째)이 원장·바닥 조회로 시간을 쓴다.
        isCurrent: () => { checks += 1; if (checks === 2) t += jump; return true; }, now: () => t, sleep: ms => { t += ms; }});
    } catch (error) { result = error; }
    return {result, sends};
  };
  const slow = run(60_000);
  assert.equal(slow.result.code, 'KADAN_HUMAN_ACTIVE');
  assert.equal(slow.sends, 1, '세대 조회 중 마감을 넘긴 오래된 첫 안내는 보내지 않는다');
  const exact = run(0);
  assert.equal(exact.result.mailId, 'm', '정확히 마감(100ms)이면 보낸다');
  assert.equal(exact.sends, 2);
});

const AUTOPILOT_ON = {kind: 'autopilot', phase: 'on', t: '2026-12-11T00:00:00.000Z', text: '밤새 진행', by: 'kyle'};
const AUTOPILOT_NOW = Date.parse('2026-12-11T01:00:00Z');
// 실제 runAdopt + startWith + promoteBriefSender + lateAutopilotFor를 모의 바닥·원장으로 잇는다.
function promoteWorld({entries = [AUTOPILOT_ON], profile = 'super', flags = {}, failSends = 0, afterFirst, pid = '41'} = {}) {
  let started = false, ledger = entries;
  const records = [], messages = [], startFlags = [], c = clock();
  const floor = {alive: () => started, pid: () => pid, read: () => '› ', assertHumanIdle: () => {}};
  const starts = {'kadan-p': {kind: 'start', session: 'kadan-p', panePid: '41'}};
  const brief = promoteBriefSender({floor, lastStart: s => starts[s] ?? null, log: () => {}, warn: () => {}, retry: {now: c.now, sleep: c.sleep},
    lateAutopilot: ({role, roleProfile}) => lateAutopilotFor({role, roleProfile, via: 'promote', home: '/격리-없음', env: {},
      read: () => ledger, record: e => records.push(e), now: () => AUTOPILOT_NOW}),
    sendGuarded: args => {
      messages.push(args.message);
      if (messages.length <= failSends) { if (afterFirst) ledger = afterFirst; throw held(); }
      return {bytes: 1, mailId: 'm-promote'};
    }});
  const run = () => runAdopt({role: 'p', flags: {model: 'gpt-6-astra', resume: '019a', harness: 'codex', profile, ...flags}, env: {},
    floor, sessionName: r => `kadan-${r}`, log: () => {}, sleep: () => {}, findTranscript: () => ({ok: true}), send: brief.send,
    start: brief.startWith((argv, startFlagsSeen) => { startFlags.push(startFlagsSeen); started = true; }, r => `kadan-${r}`)});
  return {run, records, messages, startFlags};
}

test('ac590f63-2: Autopilot 켜짐 중 promote --profile super는 승격 안내 한 통에 켜짐 본문을 붙이고 전달을 1번 기록한다', () => {
  const w = promoteWorld();
  const out = w.run();
  assert.equal(out.prompt, 'sent');
  assert.equal(w.startFlags[0]['no-prompt'], true, 'cmdStart의 일반 첫 안내는 그대로 꺼져 있다');
  assert.equal(w.messages.length, 1, '승격 안내 한 통');
  assert.ok(w.messages[0].includes(lateMessage(AUTOPILOT_ON, 'p')), '켜짐 본문(단계·지시·금지 목록)이 붙는다');
  assert.deepEqual(w.records.map(e => [e.kind, e.onAt, e.role, e.via, e.delivery, e.mailId]),
    [['autopilot-delivery', AUTOPILOT_ON.t, 'p', 'promote', 'ok', 'm-promote']]);
});

test('ac590f63-2: conductor 승격·--no-prompt 승격·Autopilot 꺼짐·대기 중 꺼짐은 본문을 붙이지 않고 기록하지 않는다', () => {
  const cases = {
    conductor: promoteWorld({profile: 'conductor'}),
    noPrompt: promoteWorld({flags: {'no-prompt': true}}),
    off: promoteWorld({entries: [AUTOPILOT_ON, {kind: 'autopilot', phase: 'off', t: '2026-12-11T00:30:00.000Z'}]}),
    none: promoteWorld({entries: []}),
    offWhileHeld: promoteWorld({failSends: 1, afterFirst: [AUTOPILOT_ON, {kind: 'autopilot', phase: 'off', t: '2026-12-11T00:30:00.000Z'}]}),
  };
  for (const [name, w] of Object.entries(cases)) {
    w.run();
    assert.deepEqual(w.records, [], `${name}: 전달 기록 없음`);
    if (name === 'noPrompt') { assert.equal(w.messages.length, 0, 'no-prompt 승격은 보내지 않는다'); continue; }
    const last = w.messages.at(-1);
    assert.ok(!last.includes(AUTOPILOT_ON.text), `${name}: 마지막으로 보낸 안내에 켜짐 본문 없음`);
  }
  assert.ok(cases.offWhileHeld.messages[0].includes(AUTOPILOT_ON.text), '처음엔 붙였다가 대기 중 꺼져 재전송에서 뺐다');
});

test('ac590f63-2: 보류가 끝까지 안 풀리면 onFailed 1번(not-sent), 첫 전송 전 세대가 바뀌면 보내지도 기록하지도 않는다', () => {
  const held_ = promoteWorld({failSends: 99});
  assert.throws(() => held_.run(), e => e.code === 'KADAN_HUMAN_ACTIVE');
  assert.equal(held_.messages.length, 3, '처음 1번 + 재전송 상한 2번(모의 바닥의 입력 확인은 통과하지만 전송이 계속 보류)');
  assert.deepEqual(held_.records.map(e => [e.via, e.delivery]), [['promote', 'not-sent']]);
  const swapped = promoteWorld({pid: '99'});
  assert.throws(() => swapped.run(), e => e.code === BRIEF_GENERATION_CHANGED);
  assert.equal(swapped.messages.length, 0, 'sendGuarded 0번');
  assert.deepEqual(swapped.records, [], 'onFailed 0번');
});

test('ac590f63-2: lateAutopilotFor는 슈퍼감독·켜짐일 때만 만들고 원장을 못 읽으면 null이다', () => {
  const base = {role: 'r', home: '/격리-없음', env: {}, record: () => {}, now: () => AUTOPILOT_NOW};
  assert.equal(lateAutopilotFor({...base, roleProfile: 'conductor', read: () => [AUTOPILOT_ON]}), null);
  assert.equal(lateAutopilotFor({...base, roleProfile: 'super', read: () => []}), null);
  assert.equal(lateAutopilotFor({...base, roleProfile: 'super', read: () => { throw new Error('원장 잠김'); }}), null);
  const late = lateAutopilotFor({...base, roleProfile: 'super', read: () => [AUTOPILOT_ON]});
  assert.equal(late.autopilot, lateMessage(AUTOPILOT_ON, 'r'));
  assert.equal(late.wanted(), true);
});
