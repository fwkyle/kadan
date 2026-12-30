// 자유 세션(solo) PR 1의 실물 왕복: 격리 홈·격리 tmux 서버에서 실제 CLI로 띄우고, 거절 종료 코드와 "아무것도 바뀌지 않음"을 본다.
// 실행기는 가짜 Node 스크립트다(실제 AI 없음). 역할 이름은 모두 가짜다. 판정 단위 시험은 solo-profile.test.mjs.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmux} from '../src/floor-tmux.mjs';
import {writeClaudeSettings} from '../src/stop-hook-settings.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function until(check, what) {
  for (let i = 0; i < 400 && !check(); i++) wait(50);
  assert.ok(check(), `기다렸지만 되지 않음: ${what}`);
}
const SOLO = 'memo-free', LEAD = 'p-lead', WORKER = 'qa-team-w';
const CMD = 'claude --model fixture-model';

test('solo 실물 왕복: 시작 거절·관계표 미등록·Stop 훅 없음·프로필 환경값·경계 거절·거울 규칙', {skip: !hasTmux}, t => {
  const home = ledgerHome();
  const prior = {socket: process.env.KADAN_SOCKET, tmpdir: process.env.TMUX_TMPDIR};
  process.env.KADAN_SOCKET = `s${process.pid}solo`;
  // 실행 폴더 안에 둬 강제 종료 때도 함께 치운다(소켓 경로 한도 104바이트보다 짧다).
  const sockDir = fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || '/tmp', 'ks-'));
  process.env.TMUX_TMPDIR = sockDir;
  t.after(() => {
    tmux(['kill-server']);
    fs.rmSync(sockDir, {recursive: true, force: true});
    for (const [key, value] of [['KADAN_SOCKET', prior.socket], ['TMUX_TMPDIR', prior.tmpdir]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  // 작업 폴더는 카단 기록 폴더 밖이어야 한다(start가 기록 폴더 안에서는 띄우지 않는다).
  const bin = path.join(home, 'bin'), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-solo-cwd-'));
  fs.mkdirSync(bin);
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  // 가짜 claude: 받은 환경값·인자를 파일로 남기고 입력을 받아 적는다.
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs=require('fs');
if(process.argv.includes('--version')){console.log('fixture');process.exit(0);}
const base=process.env.KADAN_HOME+'/'+process.env.KADAN_ROLE;
fs.writeFileSync(base+'.env',JSON.stringify({profile:process.env.KADAN_ROLE_PROFILE??null,argv:process.argv.slice(2)}));
process.stdout.write('› ');
process.stdin.on('data',b=>fs.appendFileSync(base+'.received',b));
`, {mode: 0o755});
  writeClaudeSettings(home); // Stop 훅 설정 파일이 있어야 "붙는 경우"와 견줄 수 있다
  const hierarchy = path.join(home, 'parents.json');
  fs.writeFileSync(hierarchy, JSON.stringify({[LEAD]: '@user'}));
  appendLedger({kind: 'hierarchy-loaded', path: hierarchy, hash: createHash('sha256').update(fs.readFileSync(hierarchy)).digest('hex'), pid: 100}, home);
  const env = {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_ROLE: LEAD,
    PATH: `${bin}:${process.env.PATH}`};
  delete env.TMUX; delete env.TMUX_PANE; delete env.KADAN_ROLE_PROFILE;
  const call = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], {env: {...env, ...extra}, cwd, encoding: 'utf8', timeout: 30000});
  const table = () => JSON.parse(fs.readFileSync(hierarchy, 'utf8'));
  const starts = role => readLedger(home).filter(e => e.kind === 'start' && e.role === role);
  const alive = role => tmux(['has-session', '-t', `=kadan-${role}`]).status === 0;
  const seen = role => JSON.parse(fs.readFileSync(path.join(home, `${role}.env`), 'utf8'));
  const refusedStart = (args, pattern, role = args[0]) => {
    const before = [readLedger(home).length, JSON.stringify(table())];
    const r = call(['start', ...args]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
    assert.equal(alive(role), false, '세션을 만들지 않는다');
    assert.deepEqual([readLedger(home).length, JSON.stringify(table())], before, '원장·관계표를 바꾸지 않는다');
  };

  // 시작 전 거절: --cmd 없음, --parent, 이름 검사(조직 낱말·감독 꼴·관계표에 있는 이름·기반 세션).
  refusedStart([SOLO, '--hidden', '--profile', 'solo'], /--profile solo는 --cmd <명령>이 필요하다/u);
  refusedStart([SOLO, '--hidden', '--profile', 'solo', '--cmd', CMD, '--parent', LEAD], /--profile solo는 --parent를 받지 않는다/u);
  refusedStart(['p-작업자-9', '--hidden', '--profile', 'solo', '--cmd', CMD], /자유 세션\(solo\) 이름으로 쓸 수 없다/u);
  refusedStart(['memo-감독', '--hidden', '--profile', 'solo', '--cmd', CMD], /감독으로 읽힌다/u);
  refusedStart([LEAD, '--hidden', '--profile', 'solo', '--cmd', CMD], /관계표에 상위나 하위로/u);
  // 정규화하면 다른 이름이 되는 이름(1차 검수 재현): 세션 이름이 kadan-watch·kadan-qa-note가 되어 기반 세션을 가로채거나
  // 창 안 역할 값이 달라져 경계 검사를 비켜 가던 이름이다.
  refusedStart(['watch!', '--hidden', '--profile', 'solo', '--cmd', CMD], /글자·숫자·_·-만 쓸 수 있다/u, 'watch');
  refusedStart(['qa.note', '--hidden', '--profile', 'solo', '--cmd', CMD], /글자·숫자·_·-만 쓸 수 있다/u, 'qa-note');

  // 대조: 작업자는 관계표에 오르고 Stop 훅 설정과 프로필 환경값을 받는다.
  // 이 호출이 tmux 서버를 처음 만든다. 자유 세션 창 안에서 부른 것처럼 부모 환경에 solo 표시를 넣어 둔다:
  // 서버 전역 환경으로 새면 뒤에 뜨는 프로필 없는 세션의 Stop 훅이 꺼진다(1차 검수 재현).
  const worker = call(['start', WORKER, '--hidden', '--profile', 'worker', '--cmd', CMD, '--no-prompt'], {KADAN_ROLE_PROFILE: 'solo'});
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(table()[WORKER], LEAD);
  assert.match(starts(WORKER).at(-1).cmd, /--settings/);
  until(() => fs.existsSync(path.join(home, `${WORKER}.env`)), '작업자 가짜 실행기 시작');
  assert.equal(seen(WORKER).profile, 'worker');
  assert.ok(seen(WORKER).argv.includes('--settings'));
  assert.doesNotMatch(tmux(['show-environment', '-g']).stdout, /KADAN_ROLE_PROFILE/u, '서버 전역 환경에 프로필 표시가 남지 않는다');

  // 프로필 없는 세션: 부모 환경의 solo 표시도, 이미 떠 있는 서버 전역 환경에 남은 표시도 물려받지 않는다(둘째 방어: 명령 앞 unset).
  const PLAIN = 'plain-one', PLAIN2 = 'plain-two';
  const plainOne = call(['start', PLAIN, '--hidden', '--cmd', CMD, '--no-prompt'], {KADAN_ROLE_PROFILE: 'solo'});
  assert.equal(plainOne.status, 0, plainOne.stderr);
  until(() => fs.existsSync(path.join(home, `${PLAIN}.env`)), '프로필 없는 세션 시작');
  assert.equal(seen(PLAIN).profile, null);
  assert.ok(seen(PLAIN).argv.includes('--settings'), '프로필 없는 claude 세션에는 지금처럼 Stop 훅 설정이 붙는다');
  assert.equal(tmux(['set-environment', '-g', 'KADAN_ROLE_PROFILE', 'solo']).status, 0);
  const plainTwo = call(['start', PLAIN2, '--hidden', '--cmd', CMD, '--no-prompt']);
  assert.equal(plainTwo.status, 0, plainTwo.stderr);
  until(() => fs.existsSync(path.join(home, `${PLAIN2}.env`)), '전역 환경에 표시가 남은 서버에서 프로필 없는 세션 시작');
  assert.equal(seen(PLAIN2).profile, null, '서버 전역 환경의 solo 표시를 물려받지 않는다');
  assert.equal(tmux(['set-environment', '-g', '-u', 'KADAN_ROLE_PROFILE']).status, 0);

  // solo: 뜨지만 관계표·Stop 훅·첫 안내가 없고, 세션 환경값은 solo다. --difficulty normal은 받는다.
  const tableBefore = JSON.stringify(table());
  const solo = call(['start', SOLO, '--hidden', '--profile', 'solo', '--cmd', CMD, '--difficulty', 'normal']);
  assert.equal(solo.status, 0, solo.stderr);
  assert.equal(alive(SOLO), true);
  const started = starts(SOLO).at(-1);
  assert.equal(started.roleProfile, 'solo');
  assert.doesNotMatch(started.cmd, /--settings/);
  assert.equal(JSON.stringify(table()), tableBefore, '관계표에 올리지 않는다');
  assert.doesNotMatch(solo.stderr + solo.stdout, /감시 등록/u);
  until(() => fs.existsSync(path.join(home, `${SOLO}.env`)), 'solo 가짜 실행기 시작');
  assert.deepEqual(seen(SOLO), {profile: 'solo', argv: ['--model', 'fixture-model']});
  wait(500);
  assert.equal(readLedger(home).some(e => e.kind === 'send' && e.role === SOLO), false, '첫 안내를 보내지 않는다');
  assert.equal(fs.existsSync(path.join(home, `${SOLO}.received`)), false);

  // 살아 있는 solo에 다시 붙어도(프로필 생략) 관계표에 올리지 않는다.
  const again = call(['start', SOLO, '--hidden']);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.stringify(table()), tableBefore);
  assert.equal(starts(SOLO).at(-1).roleProfile, 'solo');

  // 조직 경계: 배정 입구·연결 우편은 종료 2, 연결 없는 우편은 간다.
  const ledgerBefore = readLedger(home).length;
  const owner = call(['work', 'create', 'r/work-solo', '--title', 't', '--goal', 'g', '--scope', 's', '--acceptance', 'a',
    '--owner', SOLO, '--repo-path', cwd, '--board', 'p']);
  assert.equal(owner.status, 2, owner.stderr);
  assert.match(owner.stderr, /자유 세션\(solo\) memo-free에게는 업무 책임\(owner\)을 맡길 수 없다/u);
  const linked = call(['mail', SOLO, '--work', 'r/work-solo', '연결 우편']);
  assert.notEqual(linked.status, 0);
  assert.match(linked.stderr, /업무·실행에 연결한 우편\(--work·--execution\)을 보낼 수 없다/u);
  assert.equal(readLedger(home).length, ledgerBefore, '거절은 원장에 아무것도 남기지 않는다');
  const plain = call(['mail', SOLO, 'SOLO_PLAIN_MAIL']);
  assert.equal(plain.status, 0, plain.stderr);
  until(() => fs.existsSync(path.join(home, `${SOLO}.received`))
    && fs.readFileSync(path.join(home, `${SOLO}.received`), 'utf8').includes('SOLO_PLAIN_MAIL'), '연결 없는 우편 전달');

  // 연결 없는 단건 질문(--expect-reply)도 그대로 간다.
  const question = call(['mail', SOLO, '--expect-reply', 'SOLO_QUESTION_MAIL']);
  assert.equal(question.status, 0, question.stderr);
  until(() => fs.readFileSync(path.join(home, `${SOLO}.received`), 'utf8').includes('SOLO_QUESTION_MAIL'), '연결 없는 질문 우편 전달');

  // solo 창 안의 승격 세 이름은 승격 길로 간다(PR 4). 이 가짜 실행기는 대화 기록을 열지 않아 원본 대화를 확정하지 못하므로
  // 세션을 만들기 전에 사용법 거절(종료 2)로 끝난다: 비서 확인 요청도, 새 세션도, 원장 기록도 남기지 않는다.
  const beforePromote = {ledger: readLedger(home).length, sessions: tmux(['list-sessions', '-F', '#{session_name}']).stdout};
  for (const name of ['take', 'adopt', 'promote']) {
    const r = call([name], {KADAN_ROLE: SOLO});
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.match(r.stderr, /자유 세션 memo-free이\(가\) 연 대화를 하나로 확정하지 못했다.*확정되기 전에는 승격하지 않는다/u);
    assert.doesNotMatch(r.stdout + r.stderr, /비서 우편함에 확인 요청 저장/u);
  }
  // 밖에서 --from: 같은 원본 확인을 거치고, 원본을 두 가지로 가리키거나 solo가 아닌 역할을 가리키면 거절한다.
  const from = call(['take', '--from', SOLO], {KADAN_ROLE: ''});
  assert.equal(from.status, 2, from.stderr);
  assert.match(from.stderr, /연 대화를 하나로 확정하지 못했다/u);
  const both = call(['take', '--from', SOLO, '--resume', 'abc', '--harness', 'claude'], {KADAN_ROLE: ''});
  assert.equal(both.status, 2, both.stderr);
  assert.match(both.stderr, /--from과 --resume·--harness를 같이 줄 수 없다/u);
  const elsewhere = spawnSync(process.execPath, [cli, 'take', '--from', SOLO], {env: {...env, KADAN_ROLE: ''}, cwd: os.tmpdir(), encoding: 'utf8', timeout: 30000});
  assert.equal(elsewhere.status, 2, elsewhere.stderr);
  assert.match(elsewhere.stderr, /부른 폴더가 자유 세션 memo-free을\(를\) 띄운 폴더와 다르거나 확인할 수 없다/u);
  assert.equal(readLedger(home).length, beforePromote.ledger, '승격 거절은 원장에 아무것도 남기지 않는다');
  assert.equal(tmux(['list-sessions', '-F', '#{session_name}']).stdout, beforePromote.sessions, '승격 거절은 세션을 만들지 않는다');
  assert.equal(alive(SOLO), true, '원본 solo는 그대로 살아 있다');
  const accept = call(['take', 'accept', 'missing-id', '--summary', '요약'], {KADAN_ROLE: SOLO});
  assert.doesNotMatch(accept.stderr, /승격하지 않는다/u);

  // 거울 규칙: 끈 뒤 같은 이름을 다른 프로필·프로필 없이 새로 띄우지 못하고, solo로는 다시 띄운다.
  const stopped = call(['stop', SOLO]);
  assert.equal(stopped.status, 0, stopped.stderr);
  until(() => !alive(SOLO), 'solo 세션 종료');
  refusedStart([SOLO, '--hidden', '--profile', 'worker', '--cmd', CMD, '--no-prompt'], /자유 세션\(solo\)으로 쓴 이름이다 — --profile worker로 새로 띄울 수 없다/u);
  refusedStart([SOLO, '--hidden', '--cmd', CMD], /프로필 없이 새로 띄울 수 없다/u);
  const reborn = call(['start', SOLO, '--hidden', '--profile', 'solo', '--cmd', CMD]);
  assert.equal(reborn.status, 0, reborn.stderr);
  assert.equal(JSON.stringify(table()), tableBefore);
});
