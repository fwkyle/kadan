import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ledgerHome, appendLedger, readLedger} from '../src/ledger.mjs';
import {tmuxFloor, tmux, serverAbsent} from '../src/floor-tmux.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {reopenRole} from '../src/reopen.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchRoleState} from '../src/watch-role-facts.mjs';
import {collectRoles} from '../src/watch-roles.mjs';
import {sleepOne, sleepDeps} from '../src/commands/sleep.mjs';
import {commandWords} from '../src/ai-identity.mjs';

// 실제 tmux·ps·lsof·CLI로 "끌 때 대화 번호 남기기 → 그 번호로 다시 열기" 왕복을 확인한다.
// 실행기는 가짜 Node 스크립트이고(실제 AI 없음), 격리 홈·격리 tmux 서버만 쓴다(restart-tmux.test.mjs와 같은 틀).
const A = '0197aaaa-1111-4222-8333-444455556666', B = '0197bbbb-1111-4222-8333-444455556666';
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
// 가짜 실행기·자식은 부모(창 안 프로세스)가 사라지면 스스로 끝난다.
const WATCH_PARENT = "const pp=process.ppid;setInterval(()=>{try{process.kill(pp,0)}catch{process.exit(0)}},200);";
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// 조건이 참이 될 때까지 최대 20초 기다린다(부하가 높을 때 가짜 실행기가 늦게 뜬다). 끝내 안 되면 무엇을 기다렸는지 밝히고 실패한다.
function until(check, what) {
  for (let i = 0; i < 400 && !check(); i++) wait(50);
  assert.ok(check(), `기다렸지만 되지 않음: ${what}`);
}

function setup(t, name) {
  const home = ledgerHome();
  const prior = {socket: process.env.KADAN_SOCKET, tmpdir: process.env.TMUX_TMPDIR};
  process.env.KADAN_SOCKET = `o${process.pid}${name}`;
  const sockDir = fs.mkdtempSync('/tmp/ko-'); // 소켓 경로가 길면 tmux가 거절한다
  process.env.TMUX_TMPDIR = sockDir;
  t.after(() => {
    tmux(['kill-server']);
    fs.rmSync(sockDir, {recursive: true, force: true});
    for (const [key, value] of [['KADAN_SOCKET', prior.socket], ['TMUX_TMPDIR', prior.tmpdir]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const dir = path.join(home, name);
  fs.mkdirSync(path.join(dir, 'codex-home/sessions/2026/11/10'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'codex-home/thread-writer-locks'), {recursive: true});
  const rollout = id => path.join(dir, `codex-home/sessions/2026/11/10/rollout-2026-11-10T16-35-00-${id}.jsonl`);
  const lock = id => path.join(dir, `codex-home/thread-writer-locks/${id}.lock`);
  for (const f of [rollout(A), rollout(B), lock(A), lock(B)]) fs.writeFileSync(f, '{}');
  const ready = path.join(dir, 'ready');
  fs.writeFileSync(path.join(dir, 'child.js'), `const fs=require('fs');const fds=process.argv.slice(2).map(f=>fs.openSync(f,'r'));
fs.writeFileSync(${JSON.stringify(ready)}+'.child','ok');${WATCH_PARENT}`);
  // 가짜 codex 본체: HOLD로 받은 파일을 열고, `resume <id>`로 뜨면 그 대화의 lock·저장 파일을 연다(다시 열렸는지의 증거).
  const fake = path.join(dir, 'codex');
  fs.writeFileSync(fake, `#!${process.execPath}
const fs=require('fs');const cp=require('child_process');
const fds=(process.env.HOLD||'').split(',').filter(Boolean).map(f=>fs.openSync(f,'r'));
const ri=process.argv.indexOf('resume');
if(ri>0&&process.argv[ri+1]){const id=process.argv[ri+1];const base=__dirname;for(const f of [base+'/codex-home/thread-writer-locks/'+id+'.lock',base+'/codex-home/sessions/2026/11/10/rollout-2026-11-10T16-35-00-'+id+'.jsonl'])try{fs.openSync(f,'r')}catch{}
fs.writeFileSync(${JSON.stringify(ready)}+'.resumed',JSON.stringify({id,cwd:process.cwd(),argv:process.argv.slice(2)}));}
if(process.env.CHILD_FILES)cp.spawn(process.execPath,[${JSON.stringify(path.join(dir, 'child.js'))},...process.env.CHILD_FILES.split(',')],{stdio:'ignore'});
// SELF_CMD(잠재우기 PR-1): 창 안에서 자기 역할에 카단 명령을 친다(AI 도구처럼 자기 프로세스 묶음에서 돌리고, 세션이 끊기면 그 묶음을 죽인다).
// 시작 기록이 원장에 적힌 뒤(ready.go)에 친다. 결과는 ready.self에 남긴다.
if(process.env.SELF_CMD){const go=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(ready)}+'.go'))return;clearInterval(go);
const c=cp.spawn(process.execPath,[${JSON.stringify(cli)},...process.env.SELF_CMD.split(':')],{env:process.env,detached:true,stdio:['ignore','pipe','pipe']});
let o='',e='';c.stdout.on('data',d=>o+=d);c.stderr.on('data',d=>e+=d);
process.on('SIGHUP',()=>{try{process.kill(-c.pid,'SIGKILL')}catch{}process.exit(129)});
c.on('close',status=>fs.writeFileSync(${JSON.stringify(ready)}+'.self',JSON.stringify({status,stdout:o,stderr:e})));},50);}
console.log('›');fs.writeFileSync(${JSON.stringify(ready)},'ok');${WATCH_PARENT}`, {mode: 0o700});
  const settings = settingsWith({codex: {
    spawn: `${fake} --model {model} -c e={effort}`, resume: `${fake} --model {model} -c e={effort} resume {conversation}`,
    models: [{model: 'test-model', efforts: ['low']}],
    conversation: {kind: 'open-file', pattern: '/sessions/.+/rollout-[0-9T-]+-([0-9a-f-]{36})\\.jsonl$',
      evidence: ['/thread-writer-locks/([0-9a-f-]{36})\\.lock$']}}});
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(settings));
  return {home, dir, fake, rollout, lock, ready, work: sockDir};
}

// 역할의 작업 폴더는 KADAN_HOME 밖이어야 한다. 소켓 폴더가 이미 홈 밖의 정리 대상이라 그것을 쓴다.
function launch(env, {fake, ready, work}, session, role, extra = {}) {
  const cmd = `${fake} --model test-model -c e=low`;
  const created = tmuxFloor.create({session, role, cwd: work, cmd: `env ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')} ${cmd}`});
  appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: work, cmd, roleProfile: 'worker', by: 'test', ...created,
    ...extra});
  until(() => fs.existsSync(ready) && (!env.CHILD_FILES || fs.existsSync(ready + '.child')), '가짜 실행기가 파일을 열었다');
  return created;
}
const kadan = (...args) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8',
  env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: ''}});
const of = session => readLedger().filter(e => e.session === session);
const skip = spawnSync('tmux', ['-V']).status !== 0;

test('실제 CLI: 시작 → stop(원장에 번호) → reopen(같은 번호·폴더·모델) → 다시 stop(같은 번호)', {skip}, t => {
  const s = setup(t, 'round');
  const created = launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, 'kadan-roundcase', 'roundcase');
  const stopped = kadan('stop', 'roundcase');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.equal(stopped.stdout, '종료됨: kadan-roundcase\n', 'stdout은 예전과 같은 한 줄이다');
  assert.equal(tmuxFloor.alive('kadan-roundcase'), false);
  const [start, stop] = of('kadan-roundcase');
  assert.equal(stop.kind, 'stop');
  assert.equal(stop.conversation, A);
  assert.equal(stop.conversationStart, startDigest(start));

  // 꺼진 역할에 우편: 보관(종료 0)은 그대로이고, 다시 여는 명령 안내는 stderr에만 나온다.
  const mail = kadan('mail', 'roundcase', '끝난 뒤 질문');
  assert.equal(mail.status, 0, mail.stdout + mail.stderr);
  assert.match(mail.stderr, /받는 역할 roundcase은\(는\) 꺼져 있습니다 — 같은 대화로 다시 열기: kadan wake roundcase/);
  assert.doesNotMatch(mail.stdout, /reopen/);
  assert.equal(JSON.parse(mail.stdout.trim().split('\n').at(-1)).wake, 'watch-required', 'stdout 마지막 줄은 예전처럼 보관 영수증 JSON이다');

  fs.rmSync(s.ready, {force: true});
  const reopened = kadan('reopen', 'roundcase');
  assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
  assert.match(reopened.stdout, new RegExp(`^다시 열림: kadan-roundcase \\(codex test-model, 대화 ${A}, pane PID \\d+, 창: `));
  assert.match(reopened.stderr, /대화 파일이 남아 있는지는 확인하지 못했다/, '이 시험 설정에는 stored 칸이 없다');
  assert.equal(tmuxFloor.alive('kadan-roundcase'), true);
  assert.notEqual(String(tmuxFloor.pid('kadan-roundcase')), String(created.panePid), '새 프로세스다');
  until(() => fs.existsSync(s.ready + '.resumed'), '다시 연 가짜 실행기가 resume 표시를 남겼다');
  const resumed = JSON.parse(fs.readFileSync(s.ready + '.resumed', 'utf8'));
  assert.equal(resumed.id, A, '가짜 실행기가 같은 대화 번호로 떴다');
  assert.equal(fs.realpathSync(resumed.cwd), fs.realpathSync(s.work), '같은 작업 폴더다');
  assert.deepEqual(resumed.argv, ['--model', 'test-model', '-c', 'e=low', 'resume', A, '--no-alt-screen']);
  const after = of('kadan-roundcase').slice(2);
  // 우편 보관 기록(받는 이름으로 남는 것)은 빼고 본다: reopen이 더한 것은 start 하나다.
  const added = after.filter(e => e.kind === 'start');
  assert.equal(added.length, 1);
  assert.equal(added[0].reopenConversation, A); assert.equal(added[0].reopenOf, startDigest(start));
  assert.equal(added[0].reopenStopAt, stop.t); assert.equal(added[0].roleProfile, 'worker');
  assert.equal(added[0].conversationMode, 'resume'); assert.equal(added[0].model, 'test-model');
  assert.equal(fs.realpathSync(added[0].cwd), fs.realpathSync(s.work));
  const kinds = readLedger().map(e => e.kind);
  assert.equal(kinds.includes('compare-pick'), false, '비교 모드 예약을 만들지 않는다');
  assert.equal(readLedger().filter(e => e.kind === 'send' && e.session === 'kadan-roundcase' && e.t > added[0].t).length, 0, '시작 안내 우편을 보내지 않는다');

  // 살아 있으면 다시 열지 않는다.
  const twice = kadan('reopen', 'roundcase');
  assert.notEqual(twice.status, 0);
  assert.match(twice.stderr, /이미 살아 있다/);
  // 다시 연 세대를 끄면 같은 번호가 다시 남는다(가짜 실행기가 resume으로 그 대화 파일을 열었다).
  until(() => fs.existsSync(s.ready), '다시 연 가짜 실행기가 대화 파일을 열었다');
  const again = kadan('stop', 'roundcase');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  const lastStop = of('kadan-roundcase').findLast(e => e.kind === 'stop');
  assert.equal(lastStop.conversation, A);
  assert.equal(lastStop.conversationStart, startDigest(of('kadan-roundcase').findLast(e => e.kind === 'start')));
});

// 잠재우기 PR-1(2026-12-03): 실제 tmux·CLI로 재우고 같은 대화로 깨운다(기대값 표 1·4·50·55줄의 명령 수준 확인).
test('실제 CLI: sleep(잠재움 줄·--json) → 다시 sleep(이미 잠듦) → wake(같은 대화) → sleep → start(잠든 이름 경고)', {skip}, t => {
  const s = setup(t, 'sleep');
  const session = 'kadan-sleepcase';
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, session, 'sleepcase');
  const slept = kadan('sleep', 'sleepcase', '--json');
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  const body = JSON.parse(slept.stdout);
  assert.deepEqual(Object.keys(body), ['results'], 'stdout은 JSON 한 덩어리다');
  assert.deepEqual({role: body.results[0].role, ok: body.results[0].ok, result: body.results[0].result, heldWorks: body.results[0].heldWorks},
    {role: 'sleepcase', ok: true, result: 'slept', heldWorks: []});
  assert.match(slept.stderr, new RegExp(`잠재움: ${session} \\(codex, 대화 ${A.slice(0, 8)}, 깨우기: kadan wake sleepcase\\)`), '사람용 줄은 stderr로 간다');
  assert.equal(tmuxFloor.alive(session), false);
  const stop = of(session).findLast(e => e.kind === 'stop');
  assert.equal(stop.sleep, true);
  assert.equal(stop.conversation, A);
  assert.equal(stop.conversationStart, startDigest(of(session).find(e => e.kind === 'start')));
  assert.equal(Object.hasOwn(stop, 'repoRoot'), false, 'git 저장소가 아닌 작업 폴더면 repoRoot 칸을 싣지 않는다');
  const twice = kadan('sleep', 'sleepcase');
  assert.equal(twice.status, 0, twice.stdout + twice.stderr);
  assert.equal(twice.stdout, '이미 잠들어 있음: sleepcase\n');

  fs.rmSync(s.ready, {force: true});
  const woke = kadan('wake', 'sleepcase');
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  assert.match(woke.stdout, new RegExp(`^다시 열림: ${session} \\(codex test-model, 대화 ${A}, `), 'wake는 reopen과 같은 명령이다');
  until(() => fs.existsSync(s.ready + '.resumed'), '깨운 가짜 실행기가 resume 표시를 남겼다');
  assert.equal(JSON.parse(fs.readFileSync(s.ready + '.resumed', 'utf8')).id, A, '같은 대화 번호로 떴다');
  assert.equal(of(session).findLast(e => e.kind === 'start').reopenConversation, A);

  // owner인 열린 업무가 있으면 --force로 재울 때 보류하고, 깨울 때 그 업무만 다시 연다(실제 명령의 출력까지).
  until(() => fs.existsSync(s.ready), '깨운 가짜 실행기가 대화 파일을 열었다');
  const works = new WorkStore(s.home), key = 'demo/sleepcase-work';
  works.create({key, title: '시험', goal: '목표', scope: '범위', acceptance: '조건', owner: 'sleepcase', repoPath: s.work});
  const refused = kadan('sleep', 'sleepcase');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^거절\(owned-open-works\): sleepcase — .*demo\/sleepcase-work.* — 넘기거나 --force\(보류로 돌린다\)/);
  assert.equal(tmuxFloor.alive(session), true, '거절이면 끄지 않는다');
  const forced = kadan('sleep', 'sleepcase', '--force');
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.match(forced.stdout, new RegExp(`^잠재움: ${session} .*\n보류로 돌림: ${key} \\(깨우면 다시 열린다\\)\n`));
  assert.match(forced.stdout, /경고\(stored-unchecked\)/, '이 시험 설정에는 stored 칸이 없어 경고가 한 줄 붙는다');
  assert.equal(works.get(key).status, 'hold');
  assert.deepEqual(of(session).findLast(e => e.kind === 'stop').sleepHeldWorks, [{key, revision: 2}]);
  fs.rmSync(s.ready, {force: true});
  const unheld = kadan('reopen', 'sleepcase');
  assert.equal(unheld.status, 0, unheld.stdout + unheld.stderr);
  assert.match(unheld.stdout, new RegExp(`\n보류 풂: ${key}\n`), 'reopen·wake 모두 푼다');
  assert.equal(works.get(key).status, 'open');

  // 다시 재운 뒤 같은 이름으로 새로 시작하면 막지 않고 알린다. 보류한 업무는 풀지 않고 그 키를 같이 알린다.
  until(() => fs.existsSync(s.ready), '다시 깨운 가짜 실행기가 대화 파일을 열었다');
  const again = kadan('sleep', 'sleepcase', '--force');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, new RegExp(`^잠재움: ${session} `));
  const started = kadan('start', 'sleepcase', '--cmd', `${s.fake} --model test-model -c e=low`, '--no-prompt', '--profile', 'worker');
  assert.match(started.stderr, new RegExp('sleepcase는 잠든 역할이다 — 새 대화로 시작하면 옛 대화로 깨울 수 없다\\. 깨우려면 kadan wake sleepcase' +
    ` · 잠재울 때 보류한 업무는 풀리지 않는다: ${key}`));
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.equal(tmuxFloor.alive(session), true, '시작은 그대로 된다');
  assert.equal(works.get(key).status, 'hold', '새로 시작해도 보류는 풀지 않는다');
});

// 잠재우기 PR-1 기대값 표 31·34줄과 감독 수정-1: 역할이 자기 세션 안에서 kadan sleep을 치는 실제 왕복.
test('실제 tmux: 역할이 자기 세션 안에서 kadan sleep하면 넘겨받은 프로세스가 끄고 잠재움 줄을 쓴다 — 응답 중 여부는 보지 않는다', {skip}, t => {
  const s = setup(t, 'selfsleep');
  const session = 'kadan-selfsleep', role = 'selfsleep';
  const env = {HOLD: `${s.lock(A)},${s.rollout(A)}`, SELF_CMD: `sleep:${role}`, KADAN_ROLE: role, KADAN_HOME: s.home,
    KADAN_SOCKET: process.env.KADAN_SOCKET, TMUX_TMPDIR: process.env.TMUX_TMPDIR, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'};
  launch(env, s, session, role);
  fs.writeFileSync(s.ready + '.go', 'go'); // 시작 기록을 쓴 뒤에 치게 한다
  const selfOut = () => (fs.existsSync(s.ready + '.self') ? fs.readFileSync(s.ready + '.self', 'utf8') : '(창 안 명령 결과 없음)');
  until(() => !tmuxFloor.alive(session), `세션이 꺼졌다 — 창 안 명령: ${selfOut()}`);
  until(() => of(session).some(e => e.kind === 'stop'), `잠재움 줄이 생겼다 — 창 안 명령: ${selfOut()}`);
  const stops = of(session).filter(e => e.kind === 'stop');
  assert.equal(stops.length, 1, '부른 명령은 쓰지 않고 넘겨받은 프로세스가 한 줄만 쓴다');
  assert.equal(stops[0].sleep, true);
  assert.equal(stops[0].conversation, A);
  assert.equal(stops[0].by, role, '명령을 친 쪽(KADAN_ROLE)이 by로 남는다');
  const self = JSON.parse(fs.readFileSync(s.ready + '.self', 'utf8'));
  assert.equal(self.status, 0, self.stderr);
  assert.match(self.stdout, /자기 세션 잠재우기를 분리된 프로세스로 넘김\(기록: .+\)/);
  // 넘겨받은 쪽의 기록 파일: 끄기 직전에 창 밖이었고, 결과 줄이 남는다. 가짜 실행기는 대화 파일을 확인할 수 없어 경고가 남으므로
  // 성공이어도 지우지 않는다(KDN-TODO-464).
  const logPath = /기록: (.+) — 문제없이 끝나면 지워집니다\)/.exec(self.stdout)[1];
  const rows = () => fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  until(() => rows().at(-1).step === 'done', '넘겨받은 쪽이 끝났다');
  assert.equal(rows().find(l => l.step === 'before-stop').inPaneTree, false);
  assert.equal(rows().some(l => l.step === 'out' && /^잠재움: kadan-selfsleep /.test(l.text)), true);
  assert.equal(rows().some(l => l.step === 'out' && /^경고\(stored-unchecked\)/.test(l.text)), true);
  assert.equal(rows().at(-1).ok, true);
  // 깨우면 같은 대화다.
  fs.rmSync(s.ready, {force: true});
  const woke = kadan('wake', role);
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  assert.match(woke.stdout, new RegExp(`대화 ${A}`));
});

// 감독 수정-1: 숨은 인자(--self-stop-tail)를 사람이 직접 부른 경우. 일반 kadan sleep과 같은 판정을 처음부터 다시 하고
// (응답 중 여부만 보지 않는다), 든 일이 있으면 --force 없이는 끄지 않는다 — kadan stop보다 세지 않다.
test('실제 CLI: 숨은 인자 --self-stop-tail을 사람이 직접 불러도 든 일이 있으면 끄지 않고, 없으면 잠재움 줄을 쓴다', {skip}, t => {
  const s = setup(t, 'tailhand');
  const session = 'kadan-tailhand', role = 'tailhand';
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, session, role);
  const gone = spawnSync(process.execPath, ['-e', '']).pid; // 이미 끝난 프로세스 번호(앞쪽 명령 자리)
  const body = JSON.stringify({role, parentPid: gone});
  appendLedger({kind: 'send', role, session, taskId: 'card-tail', by: 'test'});
  const refused = kadan('sleep', role, '--self-stop-tail', body);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.equal(tmuxFloor.alive(session), true, '끝내지 않은 카드가 있으면 끄지 않는다');
  assert.equal(of(session).filter(e => e.kind === 'stop').length, 0);
  // 역할 이름이 본문과 다르면 아무것도 하지 않는다.
  assert.equal(kadan('sleep', role, '--self-stop-tail', JSON.stringify({role: 'other', parentPid: gone})).status, 1);
  assert.equal(tmuxFloor.alive(session), true);
  appendLedger({kind: 'done', role, session, taskId: 'card-tail', result: 'ok', by: 'test'});
  const slept = kadan('sleep', role, '--self-stop-tail', body);
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  assert.equal(tmuxFloor.alive(session), false);
  const stop = of(session).findLast(e => e.kind === 'stop');
  assert.equal(stop.sleep, true);
  assert.equal(stop.conversation, A);
});

test('실제 CLI: 본체는 A lock만, 자식이 B 대화를 연 경우 B를 적지 않고 끈다 — reopen은 거절하고 세션을 만들지 않는다', {skip}, t => {
  const s = setup(t, 'child');
  launch({HOLD: s.lock(A), CHILD_FILES: s.rollout(B)}, s, 'kadan-childstop', 'childstop');
  const stopped = kadan('stop', 'childstop');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.equal(tmuxFloor.alive('kadan-childstop'), false, '못 찾아도 끈다');
  const stop = of('kadan-childstop').find(e => e.kind === 'stop');
  assert.equal(stop.conversation, undefined);
  assert.equal(stop.conversationMissing, 'undetermined');
  const mail = kadan('mail', 'childstop', '질문');
  assert.equal(mail.status, 0);
  assert.doesNotMatch(mail.stderr, /reopen/, '다시 열 번호가 없으면 안내하지 않는다');
  const reopened = kadan('reopen', 'childstop');
  assert.notEqual(reopened.status, 0);
  assert.match(reopened.stderr, /stop 기록에 대화 번호가 없다\(끌 때 못 찾음: undetermined\)/);
  assert.equal(tmuxFloor.alive('kadan-childstop'), false);
  assert.equal(of('kadan-childstop').filter(e => e.kind === 'start').length, 1);
});

test('실제 CLI: 없는 세션의 stop과 실행기가 아닌 세션의 stop은 예전 출력·종료 코드 그대로다', {skip}, t => {
  const s = setup(t, 'plain');
  const missing = kadan('stop', 'nosuch');
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, '오류: 세션 없음: kadan-nosuch\n');
  const created = tmuxFloor.create({session: 'kadan-shellcase', role: 'shellcase', cwd: s.work, cmd: 'sleep 300'});
  appendLedger({kind: 'start', floor: 'tmux', role: 'shellcase', session: 'kadan-shellcase', cwd: s.work, cmd: 'sleep 300', by: 'test', ...created});
  const started = Date.now();
  const stopped = kadan('stop', 'shellcase');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.equal(stopped.stdout, '종료됨: kadan-shellcase\n');
  assert.equal(stopped.stderr, '');
  assert.equal(of('kadan-shellcase').find(e => e.kind === 'stop').conversationMissing, 'not-ai-runner');
  assert.ok(Date.now() - started < 30_000);
  const reopened = kadan('reopen', 'shellcase');
  assert.notEqual(reopened.status, 0);
  assert.equal(tmuxFloor.alive('kadan-shellcase'), false);
  const usage = kadan('reopen');
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /사용법: kadan wake <역할> \[<역할>\.\.\.\] \[--hidden\] \[--json\]/);
  const help = kadan('reopen', 'shellcase', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /사용법: kadan wake/);
  assert.equal(tmuxFloor.alive('kadan-shellcase'), false, '--help는 아무것도 열지 않는다');
});

// ---- 검수 재현(PR #371 F1·F2·F4 안내)을 같은 조건으로 고정한다: 실제 tmux, 실제 CLI의 일반 start·stop, 가짜 실행기 대신 sleep ----
const CLAUDE_CMD = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions';
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', cwd, timeout: 60_000,
  env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: '', KADAN_ALT_CHECK_MS: '0'}});

// 번호를 남기고 꺼진 역할 하나를 원장에 만든다(실제 실행기는 띄우지 않는다).
function stoppedRole(s, role) {
  const session = `kadan-${role}`;
  appendLedger({kind: 'start', floor: 'tmux', role, session, panePid: '100', cwd: s.work, cmd: CLAUDE_CMD, by: 'test'});
  const prior = readLedger().findLast(e => e.kind === 'start' && e.role === role);
  appendLedger({kind: 'stop', role, session, conversation: A, conversationStart: startDigest(prior), by: 'test'});
  return session;
}
// reopen 본체를 실제 tmux 바닥으로 돌린다. 만들 세션의 명령만 sleep으로 바꾼다(실제 AI를 부르지 않는다).
function reopenInProcess(s, role, session, deps) {
  const created = [];
  const floor = {...tmuxFloor, create: options => { const evidence = tmuxFloor.create({...options, cmd: 'sleep 60'}); created.push(evidence.panePid); return evidence; }};
  const call = () => reopenRole({home: s.home, role, session, floor, settings: settingsWith(), deps: {
    read: () => readLedger(), record: entry => appendLedger(entry), modelChoices: () => new Map([['claude-haiku-5-5', ['low']]]),
    windowPolicy: () => ({}), openWindow: () => ({method: 'manual'}), register() {}, pendingCards: () => [],
    exists: () => true, homeDir: s.home, ...deps}});
  return {created, call};
}

test('검수 F1 재현: 기록 실패 정리는 그사이 일반 start가 같은 이름으로 띄운 세션을 끄지 않는다', {skip}, t => {
  const s = setup(t, 'f1');
  for (const replace of [false, true]) {
    const role = `cleanup${replace ? 'swap' : 'same'}`, session = stoppedRole(s, role);
    let replacementPid = null;
    const {created, call} = reopenInProcess(s, role, session, {
      record: () => { throw new Error('injected record failure'); },
      openWindow: () => {
        if (!replace) return {method: 'manual'};
        // 창을 여는 사이 방금 만든 프로세스가 사라지고, 일반 CLI start가 같은 이름으로 새 프로세스를 만든다.
        tmuxFloor.stop(session);
        const next = run(s.work, 'start', role, '--cmd', 'sleep 60', '--hidden', '--no-prompt');
        assert.equal(next.status, 0, next.stdout + next.stderr);
        replacementPid = String(tmuxFloor.pid(session));
        return {method: 'manual'};
      }});
    if (!replace) {
      assert.throws(call, /시작 기록 실패 — 방금 만든 .*을 닫았다/);
      assert.equal(tmuxFloor.alive(session), false, '대조: 교체가 없으면 이번 호출이 만든 세션을 닫는다');
    } else {
      assert.throws(call, /시작 기록 실패 — .*닫지 않았다\(직접 확인\)/);
      assert.notEqual(replacementPid, String(created[0]));
      assert.equal(tmuxFloor.alive(session), true, '일반 start가 띄운 세션은 살아 있다');
      assert.equal(String(tmuxFloor.pid(session)), replacementPid);
      assert.equal(String(readLedger().findLast(e => e.kind === 'start' && e.role === role).panePid), replacementPid);
    }
  }
});

test('검수 F2 재현: 확인하는 사이 일반 start·stop으로 새 세대가 떴다 꺼지면 옛 세대 대화로 열지 않는다', {skip}, t => {
  const s = setup(t, 'f2');
  const role = 'stalecase', session = stoppedRole(s, role);
  const {created, call} = reopenInProcess(s, role, session, {
    windowPolicy: () => {
      const started = run(s.work, 'start', role, '--cmd', 'sleep 60', '--hidden', '--no-prompt');
      assert.equal(started.status, 0, started.stdout + started.stderr);
      // kadan stop도 역할별 복원 잠금을 쥔다(2026-12-28): 다시 여는 도중에는 끼어들지 못하고 끄지 않는다.
      const refused = run(s.work, 'stop', role);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /역할 복원이 진행 중입니다/);
      assert.equal(tmuxFloor.alive(session), true);
      // 잠금을 쥐지 않는 길(옛 버전의 stop 등)로 꺼져 기록까지 남은 경우에도 옛 세대로 열지 않아야 한다.
      tmuxFloor.stop(session);
      appendLedger({kind: 'stop', role, session, conversationMissing: 'not-ai-runner', by: 'test'});
      return {};
    }});
  assert.throws(call, /확인하는 사이 kadan-stalecase의 역할 세대가 바뀌었다/);
  assert.deepEqual(created, [], '세션을 만들지 않는다');
  assert.equal(tmuxFloor.alive(session), false);
  assert.equal(readLedger().some(e => e.role === role && e.reopenOf), false, 'reopen의 start 기록도 없다');
});

test('실제 CLI: 미확정 카드가 남은 역할을 reopen하면 stderr에 카드와 "감시가 이어진다"를 알린다(stdout·종료 코드는 그대로)', {skip}, t => {
  const s = setup(t, 'pend');
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, 'kadan-pendcase', 'pendcase');
  appendLedger({kind: 'send', role: 'pendcase', session: 'kadan-pendcase', taskId: 'card-p1', bytes: 1, digest: 'p', by: 'test'});
  const stopped = kadan('stop', 'pendcase');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /^미확정 카드 1건: card-p1 /);
  const reopened = kadan('reopen', 'pendcase');
  assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
  assert.match(reopened.stderr, /미확정 카드 1건: card-p1 — 감시가 이어진다\. 이미 끝난 일이면 kadan done pendcase <카드id> <ok\|failed>로 확정한다/);
  assert.match(reopened.stdout, /^다시 열림: kadan-pendcase /);
  assert.doesNotMatch(reopened.stdout, /미확정/);
  const start = of('kadan-pendcase').findLast(e => e.kind === 'start');
  assert.equal(start.reopenOf, startDigest(of('kadan-pendcase').find(e => e.kind === 'start')));
});

// 살아 있는 세션에 `kadan start <역할>`을 한 번 더 치면 명령 없는 start가 하나 더 기록된다(같은 pane PID).
// reopen은 reopenOf에 "stop 직전 그 세션의 마지막 start 기록"을 적고, 감시기는 자기가 아는 마지막 start와 대조해 발령을 잇는다.
test('실제 CLI: 살아 있는 세션을 다시 연 start가 끼어 있어도 reopen 뒤 감시 발령이 이어진다(reopenOf = stop 직전 마지막 start)', {skip}, t => {
  const s = setup(t, 'reuse');
  const role = 'reusecase', session = `kadan-${role}`;
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, session, role);
  const again = run(s.work, 'start', role, '--hidden');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /이미 살아 있음: kadan-reusecase/);
  appendLedger({kind: 'send', role, session, taskId: 'card-r1', bytes: 1, digest: 'r', by: 'test'});
  assert.equal(kadan('stop', role).status, 0);
  fs.rmSync(s.ready, {force: true});
  const reopened = kadan('reopen', role);
  assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
  assert.match(reopened.stderr, /미확정 카드 1건: card-r1 — 감시가 이어진다/);
  const events = of(session), starts = events.filter(e => e.kind === 'start'), stop = events.find(e => e.kind === 'stop');
  assert.equal(starts.length, 3);
  const [launched, reused, again3] = starts;
  assert.equal(reused.cmd, undefined, '다시 연 start에는 명령이 없다');
  assert.equal(typeof launched.outputLog, 'string', '세션을 띄운 start에는 출력 기록 경로가 있다');
  assert.equal(reused.outputLog, undefined);
  assert.equal(reused.reuseOf, startDigest(launched), '다시 연 start는 그 세대를 띄운 start의 지문을 품는다');
  assert.equal(String(reused.panePid), String(launched.panePid), '같은 pane이다');
  assert.equal(stop.conversation, A);
  assert.equal(stop.conversationStart, startDigest(launched), '세대를 띄운 start의 지문은 stop에 있다');
  assert.equal(again3.reopenOf, startDigest(reused), 'reopenOf는 stop 직전 마지막 start 기록이다');
  assert.equal(again3.reopenConversation, A);
  assert.equal(fs.realpathSync(again3.cwd), fs.realpathSync(s.work), '작업 폴더는 세대를 띄운 start의 것이다');
  // 감시기가 같은 홈을 읽는다(실제 저장 상태 경로): 끄기 전에 받은 발령이 다시 연 세대에 이어진다.
  const cards = [];
  const reader = createWatchMailReader(s.home, null, {readCards: () => cards});
  const entries = reader.project(reader.readEntries(), cards);
  assert.ok(watchRoleState(entries, cards), '저장 상태 경로가 쓰였다');
  const live = [{session, pid: String(tmuxFloor.pid(session)), alive: true}];
  const seen = collectRoles({list: () => live, read: () => '›'}, entries, null, cards, {hookHome: s.home}).observations.get(session);
  assert.deepEqual([...seen.completionDispatches.keys()], ['card-r1']);
  // 대조: 원장 전체를 훑는 경로도 같다.
  const full = collectRoles({list: () => live, read: () => '›'}, readLedger(), null, cards, {hookHome: s.home}).observations.get(session);
  assert.deepEqual([...full.completionDispatches.keys()], ['card-r1']);
});

// 세대를 구분하는 값(출력 기록 경로)이 없는 시작 기록으로 뜬 역할: 다시 열기는 되지만, 감시기는 그 기록으로 발령을 잇지 않는다.
// 명령은 "감시가 이어진다"고 말하지 않고, 다시 발령하거나 확정하라고 안내한다.
test('실제 CLI: 마지막 시작 기록에 세대를 구분하는 값이 없으면 reopen은 감시 발령이 이어지지 않는다고 알린다', {skip}, t => {
  const s = setup(t, 'bare');
  const role = 'barecase', session = `kadan-${role}`;
  const cmd = `${s.fake} --model test-model -c e=low`;
  const created = tmuxFloor.create({session, role, cwd: s.work, cmd: `env HOLD=${s.lock(A)},${s.rollout(A)} ${cmd}`});
  const {outputLog: _dropped, ...evidence} = created;
  appendLedger({kind: 'start', floor: 'tmux', role, session, cwd: s.work, cmd, roleProfile: 'worker', by: 'test', ...evidence});
  until(() => fs.existsSync(s.ready), '가짜 실행기가 파일을 열었다');
  appendLedger({kind: 'send', role, session, taskId: 'card-b1', bytes: 1, digest: 'b', by: 'test'});
  assert.equal(kadan('stop', role).status, 0);
  const reopened = kadan('reopen', role);
  assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
  assert.match(reopened.stdout, /^다시 열림: kadan-barecase /);
  assert.match(reopened.stderr, /미확정 카드 1건: card-b1 — .*감시 발령은 이어지지 않는다\. 이어서 시킬 일이면 다시 발령하고, 이미 끝난 일이면 kadan done barecase/);
  assert.doesNotMatch(reopened.stderr, /감시가 이어진다/);
  const cards = [];
  const reader = createWatchMailReader(s.home, null, {readCards: () => cards});
  const entries = reader.project(reader.readEntries(), cards);
  const live = [{session, pid: String(tmuxFloor.pid(session)), alive: true}];
  const seen = collectRoles({list: () => live, read: () => '›'}, entries, null, cards, {hookHome: s.home}).observations.get(session);
  assert.deepEqual([...seen.completionDispatches.keys()], [], '감시기도 발령을 잇지 않는다');
});

// 잠재우기 PR-1 1라운드 검수(exec-d18167ed)의 실제 tmux 재현을 기대 동작으로 뒤집은 것.
test('[d18167ed-5] 실제 tmux: 마지막 역할을 재워 서버가 끝난 뒤에도 잠재움 → 종료 → 잠재움 전환과 깨우기가 된다', {skip}, t => {
  const s = setup(t, 'lastone');
  const role = 'lastone', session = `kadan-${role}`;
  launch({HOLD: s.rollout(A)}, s, session, role);
  const slept = kadan('sleep', role);
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  assert.notEqual(tmux(['list-sessions']).status, 0, '세션이 하나뿐이었으니 tmux 서버도 끝났다');
  assert.equal(serverAbsent(), true, '서버 없음으로 확인된다');
  const ended = kadan('stop', role);
  assert.equal(ended.status, 0, ended.stdout + ended.stderr);
  assert.match(ended.stdout, new RegExp(`^잠재움을 끝냄: ${session} `));
  assert.equal(of(session).at(-1).sleepEnded, true);
  const again = kadan('sleep', role, '--json');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(JSON.parse(again.stdout).results[0].result, 'recorded');
  assert.equal(of(session).at(-1).sleep, true);
  fs.rmSync(s.ready, {force: true});
  const woke = kadan('wake', role);
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  until(() => fs.existsSync(s.ready + '.resumed'), '깨운 가짜 실행기가 resume 표시를 남겼다');
  assert.equal(JSON.parse(fs.readFileSync(s.ready + '.resumed', 'utf8')).id, A, '같은 대화 번호로 떴다');
});

test('[d18167ed-2] 실제 CLI: 시작 모델이 설정의 모델 목록에서 빠졌으면 재우지 않는다(깨우기가 거절할 역할)', {skip}, t => {
  const s = setup(t, 'nomodel');
  const role = 'nomodel', session = `kadan-${role}`;
  launch({HOLD: s.rollout(A)}, s, session, role);
  const file = path.join(s.home, 'runner-settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.runners.codex.models = [{model: 'replacement-test-model', efforts: ['low']}];
  fs.writeFileSync(file, JSON.stringify(settings));
  for (const args of [['sleep', role, '--json'], ['sleep', role, '--json', '--force']]) {
    const refused = kadan(...args);
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    const [item] = JSON.parse(refused.stdout).results;
    assert.deepEqual({result: item.result, code: item.code, forceable: item.forceable, details: item.details},
      {result: 'refused', code: 'runner-no-resume', forceable: false,
        details: {runner: 'codex', reason: 'model-missing', model: 'test-model'}});
  }
  assert.equal(tmuxFloor.alive(session), true, '거절이면 끄지 않는다');
  assert.equal(of(session).filter(e => e.kind === 'stop').length, 0);
});

// 잠재우기 PR-1 2라운드 재검수(exec-43a1617b)의 실제 CLI 재현을 기대 동작으로 뒤집은 것.
test('[43a1617b-1] 실제 CLI: 기록 실패 때 안내한 복구 명령을 그대로 치면 프리셋이 있는 역할도 같은 대화로 열린다', {skip}, t => {
  const s = setup(t, 'recover');
  const role = 'recover', session = `kadan-${role}`;
  // 작업자 프리셋이 있으면 kadan start는 설정과 다른 명령(resume 꼬리)에 --reason을 요구한다.
  const file = path.join(s.home, 'runner-settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.presets.B.roles.worker = {runner: 'codex', model: 'test-model', effort: 'low'};
  fs.writeFileSync(file, JSON.stringify(settings));
  launch({HOLD: s.rollout(A)}, s, session, role);
  // 세션을 끈 직후의 기록 단계에서 실패를 주입한다.
  let recording = false;
  const floor = {...tmuxFloor, stop(value) { tmuxFloor.stop(value); recording = true; }};
  Object.defineProperty(floor, 'name', {get() {
    if (recording) throw new Error('기록 단계 실패 주입');
    return 'tmux';
  }});
  const failed = sleepOne({home: s.home, role, floor, deps: sleepDeps(s.home, floor), log() {}, warn() {}});
  assert.equal(failed.code, 'record-failed', JSON.stringify(failed));
  assert.equal(failed.details.conversation, A);
  assert.equal(tmuxFloor.alive(session), false);
  const words = commandWords(failed.details.recover);
  assert.equal(words[0], 'kadan');
  assert.ok(words.includes('--reason'), failed.details.recover);
  // 안내한 명령을 한 글자도 바꾸지 않고, 안내한 작업 폴더에서 친다.
  const ran = spawnSync(process.execPath, [cli, ...words.slice(1)], {cwd: failed.details.cwd, encoding: 'utf8',
    env: {...process.env, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: ''}});
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  until(() => fs.existsSync(s.ready + '.resumed'), '가짜 실행기가 같은 대화로 떴다');
  assert.equal(JSON.parse(fs.readFileSync(s.ready + '.resumed', 'utf8')).id, A);
  assert.equal(tmuxFloor.alive(session), true);
});

// #529(`kadan start --as`)와의 맞물림(exec-7b12184c): 직접 지정으로 띄운 역할을 재우고 깨운다.
// 시작 기록은 --as가 남기는 꼴(launchSource: override, overrideKind: as, runnerChoice)이다.
const AS_CELLS = {launchSource: 'override', overrideKind: 'as',
  runnerChoice: {runner: 'codex', model: 'test-model', effort: 'low'}, settingsRevision: 1};

test('[7b12184c-1] 실제 CLI: --as로 띄운 역할도 재우고 깨우면 같은 대화로 열리고 직접 지정 칸이 이어진다', {skip}, t => {
  const s = setup(t, 'aswake');
  const role = 'aswake', session = `kadan-${role}`;
  launch({HOLD: s.rollout(A)}, s, session, role, AS_CELLS);
  const slept = kadan('sleep', role);
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  assert.equal(of(session).at(-1).sleep, true);
  fs.rmSync(s.ready, {force: true});
  const woke = kadan('wake', role);
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  until(() => fs.existsSync(s.ready + '.resumed'), '깨운 가짜 실행기가 resume 표시를 남겼다');
  assert.equal(JSON.parse(fs.readFileSync(s.ready + '.resumed', 'utf8')).id, A, '같은 대화 번호로 떴다');
  const started = of(session).findLast(e => e.kind === 'start');
  assert.deepEqual({launchSource: started.launchSource, overrideKind: started.overrideKind,
    runnerChoice: started.runnerChoice}, {launchSource: 'override', overrideKind: 'as',
    runnerChoice: AS_CELLS.runnerChoice}, '깨운 시작 기록에도 직접 지정 칸이 있다');
});

test('[7b12184c-2] 실제 CLI: --as 값이 지금 설정에서 막혔으면 재우지 않는다(깨우기가 거절할 역할)', {skip}, t => {
  const s = setup(t, 'asblock');
  const role = 'asblock', session = `kadan-${role}`;
  launch({HOLD: s.rollout(A)}, s, session, role, AS_CELLS);
  // 띄운 뒤 그 모델을 정책으로 막는다. 모델 목록에는 그대로 있다.
  const file = path.join(s.home, 'runner-settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.blocked = [{model: 'test-model', reason: '띄운 뒤 막음'}];
  fs.writeFileSync(file, JSON.stringify(settings));
  for (const args of [['sleep', role, '--json'], ['sleep', role, '--json', '--force']]) {
    const refused = kadan(...args);
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    const [item] = JSON.parse(refused.stdout).results;
    assert.deepEqual({result: item.result, code: item.code, forceable: item.forceable, details: item.details},
      {result: 'refused', code: 'runner-no-resume', forceable: false,
        details: {runner: 'codex', reason: 'as-not-allowed'}});
    assert.match(item.message, /정책으로 막은 모델: test-model/);
  }
  assert.equal(tmuxFloor.alive(session), true, '거절이면 끄지 않는다');
  assert.equal(of(session).filter(e => e.kind === 'stop').length, 0);
  // 대조: 막음을 풀면 잠든다.
  delete settings.blocked;
  fs.writeFileSync(file, JSON.stringify(settings));
  const slept = kadan('sleep', role);
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
});

// 잠재우기 PR-2: 이름 여러 개와 --json. 번호([W…]·[T…])는 설계 문서 "PR-2 기대값 표"의 줄이다.
test('[W2][W5][W16][T4] 실제 CLI: kadan wake --json 두 이름 — stdout은 JSON 한 덩어리, 상위부터 하나씩, 종료 0·2·1', {skip}, t => {
  const s = setup(t, 'multi');
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, 'kadan-multitop', 'multitop');
  fs.rmSync(s.ready, {force: true});
  launch({HOLD: `${s.lock(B)},${s.rollout(B)}`}, s, 'kadan-multisub', 'multisub');
  const table = path.join(s.dir, 'hierarchy.json');
  fs.writeFileSync(table, JSON.stringify({multitop: '@user', multisub: 'multitop'}));
  appendLedger({kind: 'hierarchy-loaded', path: table, by: 'fixture'});
  const slept = kadan('sleep', 'multitop', 'multisub', '--json');
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  assert.deepEqual(JSON.parse(slept.stdout).results.map(item => [item.role, item.result]),
    [['multisub', 'slept'], ['multitop', 'slept']], '재우기는 하위 → 상위');

  // 적은 순서는 하위 → 상위지만 깨우기는 상위부터 한다. 플래그 위치와 상관없이 --json은 값 없는 플래그다.
  const woke = kadan('wake', '--json', 'multisub', 'multitop');
  assert.equal(woke.status, 0, woke.stdout + woke.stderr);
  const body = JSON.parse(woke.stdout);
  assert.deepEqual(Object.keys(body), ['results'], 'stdout 전체가 JSON 한 덩어리다');
  assert.deepEqual(body.results.map(item => [item.role, item.ok, item.result, item.runner, item.model, item.window,
    item.rottieTerminalId, item.rottieTerminalIdReason, item.unheld, item.unheldSkipped]), [
    ['multitop', true, 'woken', 'codex', 'test-model', 'manual', null, 'window-none', [], []],
    ['multisub', true, 'woken', 'codex', 'test-model', 'manual', null, 'window-none', [], []]]);
  assert.equal(tmuxFloor.alive('kadan-multitop') && tmuxFloor.alive('kadan-multisub'), true);
  for (const item of body.results) assert.equal(String(tmuxFloor.pid(item.session)), String(item.panePid));
  const lines = woke.stderr.split('\n');
  const at = text => lines.findIndex(line => line.startsWith(text));
  assert.ok(at('다시 열림: kadan-multitop') >= 0 && at('다시 열림: kadan-multitop') < at('다시 열림: kadan-multisub'));
  assert.ok(lines.includes('깨움 2 · 거절 0 · 실패 0'), '사람용 줄은 모두 stderr다');
  // 이 파일의 다른 시험이 같은 원장을 쓴다. 이 시험의 두 역할만 본다.
  const reopened = () => readLedger().filter(e => e.kind === 'start' && e.reopenOf && e.role.startsWith('multi'));
  const starts = reopened().map(e => e.role);
  assert.deepEqual(starts, ['multitop', 'multisub'], '시작 줄도 상위가 먼저다');
  assert.deepEqual(starts.map(role => of(`kadan-${role}`).at(-1).reopenConversation), [A, B], '각자 자기 대화로 열렸다');

  // 이미 살아 있는 역할은 거절이다: --json 종료 2, 없으면 역할마다 한 줄 + 요약과 종료 1.
  const again = kadan('reopen', 'multitop', 'multisub', '--json');
  assert.equal(again.status, 2, again.stdout + again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).results.map(item => [item.role, item.result, item.code, item.forceable]),
    [['multitop', 'refused', 'already-alive', false], ['multisub', 'refused', 'already-alive', false]]);
  const plain = kadan('wake', 'multitop', 'multisub');
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, '깨움 0 · 거절 2 · 실패 0\n');
  assert.match(plain.stderr, /깨우지 못함: multitop — 이미 살아 있다: kadan-multitop/);
  assert.equal(reopened().length, 2, '거절은 원장 줄이 없다');
});

test('[S1][S2][S4][S5][S6] 실제 CLI: 잠든 역할에 보내면 깨우는 말로 안내한다 — 보관·종료 코드는 그대로', {skip}, t => {
  const s = setup(t, 'mailnap');
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, 'kadan-mailnap', 'mailnap');
  // S5: 살아 있는 역할에게는 아무 줄도 더하지 않는다.
  const live = kadan('mail', 'mailnap', '살아 있을 때');
  assert.doesNotMatch(live.stderr, /잠들어 있습니다|꺼져 있습니다/);
  const slept = kadan('sleep', 'mailnap', '--json');
  assert.equal(slept.status, 0, slept.stdout + slept.stderr);
  const line = '받는 역할 mailnap은(는) 잠들어 있습니다 — 깨우기: kadan wake mailnap';
  // S1: 일반 우편 — 보관(종료 0)과 stdout 영수증은 그대로, stderr 한 줄만 바뀐다.
  const mail = kadan('mail', 'mailnap', '자는 동안 온 우편');
  assert.equal(mail.status, 0, mail.stdout + mail.stderr);
  assert.ok(mail.stderr.split('\n').includes(line), mail.stderr);
  assert.doesNotMatch(mail.stderr, /꺼져 있습니다|답을 기다리는 질문은/);
  assert.equal(JSON.parse(mail.stdout.trim().split('\n').at(-1)).wake, 'watch-required');
  // S2: 답을 기다리는 질문이면 사용자에게 한 번 알린다는 말을 같은 줄에 붙인다.
  const asked = kadan('mail', 'mailnap', '--expect-reply', '자는 동안 온 질문');
  assert.equal(asked.status, 0, asked.stdout + asked.stderr);
  assert.ok(asked.stderr.split('\n').includes(`${line} · 답을 기다리는 질문은 kyle에게 한 번 알립니다`), asked.stderr);
  // S4: 보관할 수 없는 --raw는 예전처럼 실패하고 같은 줄이 더해진다.
  const raw = kadan('send', 'mailnap', '--raw', '날것');
  assert.notEqual(raw.status, 0);
  assert.ok(raw.stderr.split('\n').includes(line), raw.stderr);
  // S6: 다시 열 번호가 없는 꺼진 역할에는 줄이 없다.
  appendLedger({kind: 'start', floor: 'tmux', role: 'noconv', session: 'kadan-noconv', cwd: s.work, cmd: 'sleep 300',
    panePid: 99999, by: 'test'});
  appendLedger({kind: 'stop', role: 'noconv', session: 'kadan-noconv', by: 'test', conversationMissing: 'not-ai-runner'});
  const none = kadan('mail', 'noconv', '번호 없는 역할');
  assert.doesNotMatch(none.stderr, /잠들어 있습니다|꺼져 있습니다/);
  // 깨우면 다시 살아 있는 역할이다(줄 없음). S3(일반 종료의 "꺼져 있습니다")는 위 왕복 시험이 고정한다.
  assert.equal(kadan('wake', 'mailnap').status, 0);
});

test('[12ae6ec4-5] 실제 CLI: 잠든 역할에 답을 요청한 발령이 실패하면(보관 안 됨) 알린다는 말을 붙이지 않는다', {skip}, t => {
  const s = setup(t, 'tasknap');
  launch({HOLD: `${s.lock(A)},${s.rollout(A)}`}, s, 'kadan-tasknap', 'tasknap');
  assert.equal(kadan('sleep', 'tasknap', '--json').status, 0);
  const line = '받는 역할 tasknap은(는) 잠들어 있습니다 — 깨우기: kadan wake tasknap';
  const mails = () => readLedger().filter(e => e.kind === 'send' && e.role === 'tasknap').length;
  const before = mails();
  // 발령은 보관할 수 없다: 실패하고 질문도 남지 않는다. 깨우는 법만 알린다.
  const failed = kadan('send', 'tasknap', '--task', 'no-such-card', '--expect-reply', '답을 요청한 발령');
  assert.notEqual(failed.status, 0);
  assert.equal(mails(), before, '원장에 질문이 남지 않았다');
  assert.ok(failed.stderr.split('\n').includes(line), failed.stderr);
  assert.doesNotMatch(failed.stderr, /답을 기다리는 질문은 kyle에게 한 번 알립니다/);
  // 대조: 실제로 보관된 질문(mail --expect-reply)에는 지금처럼 붙는다.
  const asked = kadan('mail', 'tasknap', '--expect-reply', '보관되는 질문');
  assert.equal(asked.status, 0, asked.stdout + asked.stderr);
  assert.equal(mails(), before + 1);
  assert.ok(asked.stderr.split('\n').includes(`${line} · 답을 기다리는 질문은 kyle에게 한 번 알립니다`), asked.stderr);
});
