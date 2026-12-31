import "./helpers/isolated-home.mjs";
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger,readMailLedger} from '../src/ledger.mjs';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
test('09-07 실제 decision CLI 답변은 격리된 슈퍼 세션에 한번 통지한다',{skip:spawnSync('tmux',['-V']).status!==0},()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-decision-cli-'));new CardStore(home).create({repo:'qa',id:'card-a',repoPath:home,body:'# 시험'});
 const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),env={...process.env,KADAN_HOME:home,KADAN_SOCKET:path.basename(home),KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:'사람'};
 const run=(args,by='사람')=>{const r=spawnSync(process.execPath,[cli,...args],{env:{...env,KADAN_ROLE:by},encoding:'utf8'});assert.equal(r.status,0,r.stderr+r.stdout);return r.stdout};
 try{
 // 화면을 읽어 검사하므로 터미널 에코를 끈다. 에코와 cat 출력이 섞이면 한글이 깨진다(handover-cli 시험과 같은 원인).
 run(['start','qa-슈퍼감독','--cmd','stty -echo; exec cat']);
 const d=JSON.parse(run(['decision','request','qa/card-a','--question','분리할까요?','--option','분리','--option','유지','--recommend','분리','--reason','확인 필요\n- 결과 파일: /qa/card-a/result.md'],'qa-슈퍼감독'));
 const a=JSON.parse(run(['decision','answer',d.id,'--revision','1','--text','분리하세요','--choice','분리']));assert.equal(a.delivery.status,'sent');
 assert.match(run(['read','qa-슈퍼감독','--lines','30']),/결정 답변/);
 run(['decision','answer',d.id,'--revision','1','--text','분리하세요','--choice','분리']);
 const sends=readMailLedger(home).filter(e=>e.kind==='send');assert.equal(sends.length,1);
 assert.equal(sends[0].role,'qa-슈퍼감독');assert.equal(sends[0].session,'kadan-qa-슈퍼감독');assert.equal(sends[0].floor,'tmux');
 assert.notEqual(sends[0].transport,'mailbox');assert.equal(sends[0].taskId,undefined);
 }finally{spawnSync(process.execPath,[cli,'stop','qa-슈퍼감독'],{env,encoding:'utf8'})}
});
test('09-24 decision request CLI는 확인 경로 없는 요청을 원장에 쓰지 않고 거부한다',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-decision-cli-'));new CardStore(home).create({repo:'qa',id:'card-a',repoPath:home,body:'# 시험'});
 const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),env={...process.env,KADAN_HOME:home,KADAN_WINDOW:'none',KADAN_ROLE:'qa-슈퍼감독'};
 const r=spawnSync(process.execPath,[cli,'decision','request','qa/card-a','--question','Preview-1에 올라가 있음. 합칠까요?','--option','합침','--option','보류','--recommend','합침','--reason','확인 필요'],{env,encoding:'utf8'});
 assert.notEqual(r.status,0);assert.match(r.stderr+r.stdout,/확인 경로 필요/);
 const list=spawnSync(process.execPath,[cli,'decision','list'],{env:{...env,KADAN_ROLE:'사람'},encoding:'utf8'});
 assert.equal(list.status,0,list.stderr);assert.deepEqual(JSON.parse(list.stdout),[]);
});
// KDN-TODO-1160: 세션은 띄우지 않는다. 우편은 받는 이름의 우편함에 보관된다.
test('1160 실제 CLI: 옛 이름 --reply-to는 stderr 한 줄로 알리고, 답은 후임 우편함으로 간다', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-decision-cli-'));
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  const run = (by, ...args) => spawnSync(process.execPath, [cli, 'decision', ...args], {env: {...env, KADAN_ROLE: by}, encoding: 'utf8'});
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const role of ['qa-슈퍼감독', 'qa-감독', 'qa-감독2', 'qa-감독3'])
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '4242'}, home);
  const hand = (from, to) => appendLedger({kind: 'handover', phase: 'transferred', from, to, taskIds: [], handoverId: `${from}-${to}`}, home);
  hand('qa-감독', 'qa-감독2');
  const asked = run('qa-슈퍼감독', 'request', '--chat', '--question', '정할까요?', '--reply-to', 'qa-감독');
  assert.equal(asked.status, 0, asked.stderr);
  const d = JSON.parse(asked.stdout), lines = asked.stderr.split('\n').filter(line => line.includes('qa-감독'));
  assert.equal(d.replyTo, 'qa-감독2');
  assert.equal(lines.length, 1, asked.stderr);
  assert.match(lines[0], /qa-감독은\(는\).*qa-감독2/);
  const answered = run('사람', 'answer', d.id, '--revision', '1', '--text', '네');
  assert.equal(answered.status, 0, answered.stderr);
  assert.deepEqual(JSON.parse(answered.stdout).replyDelivery, {status: 'stored', role: 'qa-감독2'});
  const letters = readMailLedger(home).filter(e => e.kind === 'send').map(e => e.role);
  assert.deepEqual(letters, ['qa-슈퍼감독', 'qa-감독2']);
  t.diagnostic(`request stderr: ${asked.stderr.trim()}`);
  t.diagnostic(`request stdout replyTo: ${d.replyTo}`);
  t.diagnostic(`answer replyDelivery: ${JSON.stringify(JSON.parse(answered.stdout).replyDelivery)} / 우편 받는이: ${letters.join(', ')}`);
  // 하나로 정할 수 없으면 저장하지 않는다.
  hand('qa-감독', 'qa-감독3');
  const refused = run('qa-슈퍼감독', 'request', '--chat', '--question', '두 갈래?', '--reply-to', 'qa-감독');
  assert.notEqual(refused.status, 0); assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /지금 담당을 하나로 정할 수 없습니다.*두 갈래/);
  assert.equal(JSON.parse(run('사람', 'list').stdout).length, 1);
  t.diagnostic(`두 갈래 stderr: ${refused.stderr.trim()}`);
});
function plainHome(roles) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-decision-cli-'));
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: path.basename(home), KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_NOTIFY: 'off'};
  delete env.TMUX; delete env.TMUX_PANE;
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const [role, roleProfile] of roles) {
    appendLedger({kind: 'start', role, session: `kadan-${role.replace(/[./]/g, '-')}`, panePid: '4242', roleProfile}, home);
  }
  return {home, run: (by, ...args) => spawnSync(process.execPath, [cli, 'decision', ...args], {env: {...env, KADAN_ROLE: by}, encoding: 'utf8'})};
}
test('1160 실제 CLI: 슬래시가 든 옛 이름도 지금 담당으로 바꿔 저장하고 답이 후임 우편함에 간다', () => {
  const {home, run} = plainHome([['qa-슈퍼감독', 'super'], ['rev/감독', 'conductor'], ['rev-감독2', 'conductor']]);
  appendLedger({kind: 'handover', phase: 'transferred', from: 'rev/감독', to: 'rev-감독2', taskIds: [], handoverId: 'h'}, home);
  const asked = run('qa-슈퍼감독', 'request', '--chat', '--question', '정할까요?', '--reply-to', 'rev/감독');
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(JSON.parse(asked.stdout).replyTo, 'rev-감독2');
  assert.match(asked.stderr, /rev\/감독은\(는\).*rev-감독2/);
  const answered = run('사람', 'answer', JSON.parse(asked.stdout).id, '--revision', '1', '--text', '네');
  assert.deepEqual(JSON.parse(answered.stdout).replyDelivery, {status: 'stored', role: 'rev-감독2'});
});
test("537 실제 CLI: 이름이 '자동'인 일반 역할은 남의 채팅 결정을 닫지 못한다", () => {
  const {run} = plainHome([['qa-슈퍼감독', 'super'], ['자동', 'worker']]);
  const d = JSON.parse(run('qa-슈퍼감독', 'request', '--chat', '--question', '정할까요?').stdout);
  const refused = run('자동', 'cancel', d.id, '--revision', '1', '--reason', '정리');
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /요청자 또는 사용자만 취소/);
  assert.equal(JSON.parse(run('사람', 'show', d.id).stdout).status, 'open');
});
