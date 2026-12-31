// KDN-TODO-146: 열린 업무의 책임 역할을 그 상위가 아닌 쪽이 끄면, 상위의 우편함에 1통 남긴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {stopRole} from '../src/role-stop.mjs';

const work = (key, status = 'open') => ({key, owner: 'boss', status, executions: []});
function stop({by, parents = {boss: 'top', top: '@user'}, works = [work('r/a'), work('r/b')], alive = true, recordGone = false, again = false, selfStop = null, breakTable = false} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-owner-mail-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', floor: 'tmux', role: 'boss', session: 'kadan-boss', cmd: 'codex', panePid: '100', by: 'top'}, home);
  if (parents) {
    const file = path.join(home, 'parents.json');
    fs.writeFileSync(file, breakTable ? '{손상' : JSON.stringify(parents));
    appendLedger({kind: 'hierarchy-loaded', path: file, pid: 1, by: 'watch'}, home);
  }
  const lines = [], warns = [], saved = process.env.KADAN_ROLE;
  let live = alive;
  const floor = {name: 'fake', alive: () => live, pid: () => '100', stop: () => { live = false; }, list: () => []};
  const call = () => stopRole({role: 'boss', session: 'kadan-boss', home, floor, recordGone, selfStop, readWorks: () => works, log: l => lines.push(l), warn: l => warns.push(l),
    lookup: () => ({conversationMissing: 'undetermined'})});
  if (by) process.env.KADAN_ROLE = by; else delete process.env.KADAN_ROLE;
  let result;
  try { result = call(); if (again) call(); } finally { if (saved === undefined) delete process.env.KADAN_ROLE; else process.env.KADAN_ROLE = saved; }
  const mails = readLedger(home).filter(e => e.kind === 'send');
  return {home, result, lines, warns, mails, text: () => new Mailbox(home, mails[0].role).read(mails[0].mailId)};
}

test('상위가 아닌 쪽(다른 역할·사람·자기 자신)이 끄면 직속 상위에게 1통, 상위가 직접 끄면 보내지 않는다', () => {
  for (const by of ['other', 'boss', undefined]) {
    const s = stop({by});
    assert.equal(s.result.ok, true);
    assert.deepEqual(s.mails.map(m => [m.role, m.by, m.transport]), [['top', by ?? '사람', 'mailbox']], String(by));
    const body = JSON.stringify(s.text());
    assert.match(body, /r\/a, r\/b/); assert.match(body, /boss/);
    assert.ok(s.lines.some(l => /top의 우편함에/.test(l)), s.lines.join('|'));
  }
  assert.deepEqual(stop({by: 'top'}).mails, []);
});
test('보류·끝난 업무만 있으면 보내지 않고, 같은 종료를 다시 쳐도 1통이다', () => {
  assert.deepEqual(stop({by: 'other', works: [work('r/h', 'hold'), work('r/d', 'done')]}).mails, []);
  const gone = stop({by: 'other', alive: false, recordGone: true, again: true});
  assert.equal(gone.result.recordOnly, true);
  assert.equal(gone.mails.length, 1, '이미 사라진 세션의 꺼짐 기록도 한 번만');
  assert.equal(stop({by: 'other', recordGone: true, again: true}).mails.length, 1);
});
test('상위를 하나로 정할 수 없으면(관계표 없음·읽기 실패·줄 없음·상위가 사용자) 보내지 않고 출력에 적는다', () => {
  for (const over of [{parents: null}, {breakTable: true}, {parents: {top: '@user'}}, {parents: {boss: '@user'}}]) {
    const s = stop({by: 'other', ...over});
    assert.equal(s.result.ok, true); assert.deepEqual(s.mails, []);
    assert.ok(s.warns.some(l => /상위에게 알리지 않았습니다/.test(l)), JSON.stringify(over));
  }
  const human = stop({parents: {boss: '@user'}});
  assert.deepEqual([human.mails, human.warns], [[], []], '상위인 사용자가 직접 껐다');
});
test('자기 세션 종료를 넘긴 앞쪽은 보내지 않는다(넘겨받은 쪽이 한 번 보낸다)', () => {
  const s = stop({by: 'boss', selfStop: {isSelf: () => true, handoff: () => ({logPath: '/log/x'})}});
  assert.equal(s.result.handedOff, true); assert.deepEqual(s.mails, []);
});
test('책임 업무가 기록 상한(20건)에 걸리면 우편이 정확한 건수인 척하지 않는다', () => {
  const many = count => stop({by: 'other', works: Array.from({length: count}, (_, i) => work(`r/${i}`))});
  assert.match(JSON.stringify(many(19).text()), /열린 업무 19건: /);
  assert.match(JSON.stringify(many(21).text()), /열린 업무 20건 이상: /);
});

// 첫 stop이 세션을 끈 뒤 기록·우편을 마치기 전에 다른 프로세스의 stop이 들어온다. 둘째는 "세션 없음" 길이라 예전에는 잠금 없이 먼저 적었다.
test('겹친 두 stop: 세션을 끈 직후 끼어든 두 번째 stop은 첫 기록을 기다렸다가 "이미 꺼짐"으로 끝나고, 기록과 우편은 1건이다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-owner-mail-race-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', floor: 'tmux', role: 'boss', session: 'kadan-boss', cmd: 'codex', panePid: '100', by: 'top'}, home);
  const parents = path.join(home, 'parents.json'), ready = path.join(home, 'ready'), out = path.join(home, 'second.json');
  fs.writeFileSync(parents, JSON.stringify({boss: 'top', top: '@user'}));
  appendLedger({kind: 'hierarchy-loaded', path: parents, pid: 1, by: 'watch'}, home);
  const second = path.join(home, 'second.mjs');
  fs.writeFileSync(second, `import fs from 'node:fs';
import {stopRole} from ${JSON.stringify(new URL('../src/role-stop.mjs', import.meta.url).href)};
fs.writeFileSync(${JSON.stringify(ready)}, '');
const r = stopRole({role: 'boss', session: 'kadan-boss', home: ${JSON.stringify(home)}, recordGone: true, log() {}, warn() {},
  floor: {name: 'fake', alive: () => false, list: () => [], pid: () => null}, readWorks: () => [{key: 'r/a', owner: 'boss', status: 'open', executions: []}]});
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ok: r.ok, alreadyRecorded: r.alreadyRecorded, message: r.message}));`);
  const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let live = true, child;
  const first = stopRole({role: 'boss', session: 'kadan-boss', home, recordGone: true, log() {}, warn() {}, readWorks: () => [work('r/a')],
    lookup: () => ({conversationMissing: 'undetermined'}),
    floor: {name: 'fake', alive: () => live, list: () => [], pid: () => '100', stop: () => {
      live = false;
      child = spawn(process.execPath, [second], {env: {...process.env, KADAN_HOME: home}, stdio: 'inherit'});
      for (let i = 0; i < 200 && !fs.existsSync(ready); i++) pause(50);
      for (let i = 0; i < 20 && !fs.existsSync(out); i++) pause(50); // 잠금이 없으면 이 사이에 둘째가 먼저 적는다
    }}});
  if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
  assert.equal(first.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), {ok: true, alreadyRecorded: true});
  const events = readLedger(home);
  assert.equal(events.filter(e => e.kind === 'stop').length, 1);
  assert.deepEqual(events.filter(e => e.kind === 'send').map(e => e.role), ['top']);
});
