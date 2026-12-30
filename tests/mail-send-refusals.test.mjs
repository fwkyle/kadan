// 보내면 안 될 때 전송·저장 0건: 인계가 끝난 옛 이름(KDN-TODO-538)·등호 표기(765)·표준 입력 상한과 터미널 안내(165).
// 실제 CLI를 임시 홈·격리 소켓에서 부른다. 세션이 없는 역할이라 정상 우편은 보관 1건이 된다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger, readMailBody} from '../src/ledger.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {findDoneMarkers} from '../src/done-marker.mjs';
import {STDIN_BODY_LIMIT, readStdinBody} from '../src/stdin-body.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-send-refuse-'));
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux', KADAN_ROLE: 'boss', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  const record = entry => appendLedger(entry, home);
  const start = (role, extra = {}) => record({kind: 'start', role, session: `kadan-${role}`, panePid: 4242, ...extra});
  const stop = (role, extra = {}) => record({kind: 'stop', role, session: `kadan-${role}`, ...extra});
  const transfer = (from, to, id = `${from}-${to}`) => record({kind: 'handover', phase: 'transferred', from, to, taskIds: [], handoverId: id});
  const run = (args, {input = '', role = 'boss'} = {}) => spawnSync(process.execPath, [cli, ...args],
    {env: {...env, KADAN_ROLE: role}, cwd: os.tmpdir(), encoding: 'utf8', input, timeout: 20_000});
  const sends = () => readLedger(home).filter(e => e.kind === 'send');
  const bodies = () => sends().map(e => readMailBody(e.digest, home));
  start('worker');
  return {home, env, record, start, stop, transfer, run, sends, bodies};
}

// ── 538 ──
test('538: 인계가 끝난 옛 이름 앞 새 우편은 저장 0건으로 거절하고, 연쇄 인계의 지금 담당과 실행할 명령을 보인다', () => {
  const f = fixture();
  f.start('old'); f.start('mid'); f.transfer('old', 'mid'); f.start('now'); f.transfer('mid', 'now');
  for (const [command, extra] of [['mail', []], ['send', []], ['mail', ['--raw']], ['mail', ['--expect-reply']]]) {
    const r = f.run([command, 'old', ...extra, "it's 새 일"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /인계가 끝난 옛 이름/);
    assert.match(r.stderr, /지금 담당은 now/);
    assert.doesNotMatch(r.stderr, /kadan wake/);
    assert.equal(r.stdout, '');
  }
  assert.equal(f.sends().length, 0);
  // 사람이 보내도 같다.
  assert.equal(f.run(['mail', 'old', '새 일'], {role: ''}).status, 1);
  assert.equal(f.sends().length, 0);
});

test('538: 안내한 명령을 그대로 실행하면 후임에게 같은 옵션·같은 본문으로 1건 간다', () => {
  const f = fixture();
  f.start('old'); f.start('now'); f.transfer('old', 'now');
  const r = f.run(['mail', 'old', '--expect-reply', "it's 새 일\n둘째 줄 $HOME"]);
  const command = r.stderr.slice(r.stderr.indexOf('kadan mail '));
  const again = spawnSync('/bin/sh', ['-c', `kadan() { "${process.execPath}" "${cli}" "$@"; }\n${command}`],
    {env: f.env, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 20_000});
  assert.equal(again.status, 0, again.stderr);
  assert.equal(f.sends().length, 1);
  assert.deepEqual([f.sends()[0].role, f.sends()[0].expectReply], ['now', true]);
  assert.ok(f.bodies()[0].endsWith("it's 새 일\n둘째 줄 $HOME"), f.bodies()[0]);
});

test('538: 표준 입력 본문은 다시 넣으라고 알리고, 본문의 완료 표시는 화면에 되풀이하지 않는다', () => {
  const f = fixture();
  f.start('old'); f.start('now'); f.transfer('old', 'now');
  const piped = f.run(['mail', 'old'], {input: '긴 본문'});
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /kadan mail 'now' < 본문파일/);
  const marker = ['KADAN:DONE', 'card-a', 'ok'].join(' ');
  const marked = f.run(['mail', 'old', `결과\n${marker}`]);
  assert.equal(marked.status, 1);
  assert.equal(findDoneMarkers(marked.stderr).length, 0);
  assert.equal(f.sends().length, 0);
});

test('538: 다시 띄운 이름·되돌려받은 이름·끝나지 않은 인계는 지금처럼 보관 1건', () => {
  const cases = {
    '새 대화로 다시 띄움': f => {
      f.start('old', {cmd: 'codex resume abc'}); f.start('now'); f.transfer('old', 'now');
      f.stop('old', {conversation: 'abc'}); f.start('old', {panePid: 5151, cmd: 'codex'});
    },
    '되돌려받음': f => { f.start('old'); f.start('now'); f.transfer('old', 'now', 'h1'); f.transfer('now', 'old', 'h2'); },
    '준비만 됨': f => { f.start('old'); f.record({kind: 'handover', phase: 'prepared', from: 'old', to: 'now', taskIds: [], handoverId: 'h'}); },
    '취소됨': f => { f.start('old'); f.record({kind: 'handover', phase: 'aborted', from: 'old', to: 'now', taskIds: [], handoverId: 'h'}); },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const f = fixture(); prepare(f);
    const r = f.run(['mail', 'old', '새 일']);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.deepEqual(f.sends().map(e => e.role), ['old'], name);
  }
});

test('538: 같은 세대로 이어진 start(살아 있는 세션 재접속·같은 대화 resume)는 거절을 풀지 않는다', () => {
  const cases = {
    '재접속': f => f.start('old'),
    '같은 대화 resume': f => { f.stop('old', {conversation: 'abc'}); f.start('old', {panePid: 5151, cmd: 'codex resume abc'}); },
  };
  for (const [name, again] of Object.entries(cases)) {
    const f = fixture();
    f.start('old', {cmd: 'codex resume abc'}); f.start('now'); f.transfer('old', 'now'); again(f);
    const r = f.run(['mail', 'old', '새 일']);
    assert.equal(r.status, 1, `${name}: ${r.stdout}`);
    assert.match(r.stderr, /지금 담당은 now/, name);
    assert.equal(f.sends().length, 0, name);
  }
});

test('538: 비었거나 값이 없거나 원본이 없는 --reply-to와 빈 --task는 거절을 피하지 못한다', () => {
  const f = fixture();
  f.start('old'); f.start('now'); f.transfer('old', 'now');
  for (const args of [['mail', 'old', '--reply-to', '', '새 일'], ['mail', 'old', '--reply-to', '', '--expect-reply', '질문'],
    ['mail', 'old', '--reply-to', ' ', '새 일'], ['mail', 'old', '새 일', '--reply-to'], ['mail', 'old', '--reply-to', '없는-id', '새 일'],
    ['send', 'old', '--task', '', '새 일']]) {
    const r = f.run(args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(f.sends().length, 0, args.join(' '));
  }
});

test('538: 인계가 끝난 비서 앞 새 우편도 거절하고, 새 대화로 다시 띄운 비서·답장·사용자 앞 우편은 그대로다', () => {
  const f = fixture(), secretary = '비서';
  f.start(secretary, {cmd: 'codex resume abc'});
  const question = new Mailbox(f.home, 'boss').send({by: secretary, message: '질문', expectReply: true}).mailId;
  assert.equal(f.run(['mail', secretary, '넘기기 전']).status, 0);
  f.start('now'); f.transfer(secretary, 'now');
  const before = f.sends().length, refused = f.run(['mail', secretary, '새 일']);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /지금 담당은 now/);
  assert.equal(f.sends().length, before);
  const reply = f.run(['mail', secretary, '--reply-to', question, '--reply-final', '답']);
  assert.equal(reply.status, 0, reply.stderr);
  assert.equal(JSON.parse(reply.stdout).currentRecipient, 'now');
  assert.equal(f.run(['mail', '@user', '보고']).status, 0);
  f.stop(secretary, {conversation: 'abc'}); f.start(secretary, {panePid: 5151, cmd: 'codex'});
  assert.equal(f.run(['mail', secretary, '새 일']).status, 0);
  assert.equal(f.sends().length, before + 3);
});

test('538: 거절도 전달 상태 종료 코드 약속(확실히 안 감 = 3)을 지킨다', () => {
  const f = fixture();
  f.start('old'); f.start('비서'); f.start('now'); f.transfer('old', 'now', 'h1'); f.transfer('비서', 'now', 'h2');
  f.env.KADAN_MAIL_DELIVERY_EXIT = '1';
  for (const role of ['old', '비서']) assert.equal(f.run(['mail', role, '새 일']).status, 3, role);
});

test('538: 이미 열린 질문의 답장(옛 이름·후임 이름)과 완료 확정의 자동 결과 우편은 그대로다', () => {
  const f = fixture();
  f.start('old');
  const ask = () => new Mailbox(f.home, 'boss').send({by: 'old', message: '질문', expectReply: true}).mailId;
  const [first, second] = [ask(), ask()];
  f.record({kind: 'send', role: 'worker', session: 'kadan-worker', by: 'old', taskId: 'card-a', expectReply: true, digest: 'x', bytes: 1});
  f.start('now'); f.transfer('old', 'now');
  for (const [to, id] of [['old', first], ['now', second]]) {
    const r = f.run(['mail', to, '--reply-to', id, '--reply-final', '답']);
    assert.equal(r.status, 0, `${to}: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).currentRecipient, 'now', to);
  }
  const waiting = new Mailbox(f.home, 'now').list({view: 'waiting'});
  assert.ok(![first, second].some(id => waiting.some(letter => letter.mailId === id)), '두 질문 모두 답이 온 것으로 닫힌다');
  const before = f.sends().length;
  f.record({kind: 'done', role: 'worker', taskId: 'card-a', result: 'ok'});
  const completion = f.sends().slice(before);
  assert.deepEqual(completion.map(e => [e.systemGenerated, e.role]), [['task-completion', 'old']]);
  assert.equal(new Mailbox(f.home, 'now').read(completion[0].mailId).currentRecipient, 'now');
});

// ── 765 ──
test('765: send·mail·dispatch의 등호 표기는 종료 2, 전송·저장 0건이고 띄어 쓰는 꼴을 알린다', () => {
  const f = fixture();
  for (const args of [['mail', 'worker', '--work=r/w', '본문'], ['mail', 'worker', '본문', '--expect-reply='], ['send', 'worker', '--task=card-a', '지시'],
    ['mail', 'worker', '--reply-to=', '답'], ['dispatch', 'worker', '--task=card-a', '지시'], ['mail', 'worker', '--=x', '본문']]) {
    const r = f.run(args, {input: '표준 입력 본문'});
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /값 형태는 받지 않습니다/);
    assert.equal(r.stdout, '');
  }
  assert.match(f.run(['mail', 'worker', '--work=비밀값', '본문']).stderr, /--work=값 형태는 받지 않습니다.*--work <값>/);
  assert.doesNotMatch(f.run(['mail', 'worker', '--work=비밀값', '본문']).stderr, /비밀값/);
  assert.equal(f.sends().length, 0);
});

test('765: 모르는 옵션을 거르지 않던 다른 명령도 거절하고, `--` 뒤와 본문 속 등호는 그대로다', () => {
  const f = fixture();
  const before = readLedger(f.home).length;
  for (const args of [['plan', '판', 'card-a', '--about=설명'], ['done', 'worker', 'card-a', 'ok', '--note=메모'], ['discord', 'send', '--thread=', '본문']]) {
    assert.equal(f.run(args).status, 2, args.join(' '));
  }
  assert.equal(readLedger(f.home).length, before);
  const kept = f.run(['mail', 'worker', '값은 --model=x 로 적는다', 'a=b']);
  assert.equal(kept.status, 0, kept.stderr);
  assert.ok(f.bodies()[0].endsWith('값은 --model=x 로 적는다 a=b'));
  const passed = f.run(['limit', 'run', 'build', '--', process.execPath, '-e', 'console.log(process.argv[1])', '--', '--x=1']);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /--x=1/);
});

test('765: 스스로 등호 표기를 거절하던 명령은 자기 문구와 종료 코드를 지킨다', () => {
  const f = fixture();
  const work = f.run(['work', 'backfill-close', '--apply=true']);
  assert.equal(work.status, 2); assert.match(work.stderr, /모르는 플래그: --apply=true/);
  const senior = f.run(['senior', 'cleanup', '--dry-run=true']);
  assert.equal(senior.status, 1); assert.match(senior.stderr, /--dry-run 하나만 받는다/);
});

// ── 165 ──
test('165: 상한까지는 그대로 보내고, 1바이트라도 넘으면 자르지 않고 거절한다(한글 경계 포함)', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stdin-')), 'body.txt');
  const read = (text, limit) => {
    fs.writeFileSync(file, text);
    const fd = fs.openSync(file, 'r');
    try { return readStdinBody({fd, limit}); } finally { fs.closeSync(fd); }
  };
  const text = '가'.repeat(50_000);
  assert.equal(read(text, 150_000), text);
  assert.throws(() => read(text, 149_999), /표준 입력 본문이 너무 큽니다/);
  assert.equal(read('', 10), '');
  assert.ok(STDIN_BODY_LIMIT > 64 * 1024, '보관 우편 상한(64KiB)보다 넉넉하다');
});

test('165: CLI에서 상한을 넘는 표준 입력은 전송·저장 0건, 보통 크기는 1건', () => {
  const f = fixture();
  const big = f.run(['mail', 'worker'], {input: 'a'.repeat(STDIN_BODY_LIMIT + 1)});
  assert.equal(big.status, 1, big.stdout);
  assert.match(big.stderr, /표준 입력 본문이 너무 큽니다/);
  assert.equal(f.sends().length, 0);
  const normal = f.run(['mail', 'worker'], {input: `${'가'.repeat(10_000)}\n`});
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(f.sends().length, 1);
  assert.ok(f.bodies()[0].endsWith('가'.repeat(10_000)));
});

test('165: 실제 터미널에서 본문 없이 치면 기다리지 않고 사용 안내와 함께 끝난다', {skip: !hasTmux}, () => {
  const f = fixture(), socket = `${path.basename(f.home)}-tty`;
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {env: f.env, encoding: 'utf8', timeout: 10_000});
  const script = path.join(f.home, 'tty.sh');
  const calls = ['mail', 'send', 'dispatch'].map(command =>
    `"${process.execPath}" "${cli}" ${command} worker ${command === 'dispatch' ? '--task card-a' : ''} 2>"${f.home}/${command}.err"; echo $? >"${f.home}/${command}.code"`);
  fs.writeFileSync(script, `unset TMUX TMUX_PANE\n${calls.join('\n')}\n`);
  try {
    assert.equal(tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'tty', `/bin/sh "${script}"`).status, 0);
    const until = Date.now() + 15_000;
    while (!fs.existsSync(`${f.home}/dispatch.code`) && Date.now() < until) spawnSync('sleep', ['0.1']);
    for (const command of ['mail', 'send', 'dispatch']) {
      assert.ok(fs.existsSync(`${f.home}/${command}.code`), `${command}: 입력을 기다리며 멈췄다`);
      assert.equal(fs.readFileSync(`${f.home}/${command}.code`, 'utf8').trim(), '1', command);
      const text = fs.readFileSync(`${f.home}/${command}.err`, 'utf8');
      assert.match(text, /본문이 없습니다/); assert.match(text, new RegExp(`사용법: kadan ${command} `));
    }
    assert.equal(f.sends().length, 0);
  } finally {
    console.error(`격리 소켓 kill-server: ${socket}`);
    tmux('kill-server');
  }
});
