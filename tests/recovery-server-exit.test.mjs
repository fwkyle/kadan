// Why: tmux 서버가 막 꺼지는 순간에 물으면 "서버 없음" 대신 'server exited unexpectedly' 한 줄이 온다. 그 답 하나로 복구를
// 거절하지 않고 한 번만 다시 묻는다(KDN-TODO-330). 가짜 tmux와 가짜 기다림만 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {inspectRecovery, inspectRecoveryBatch, restoreRecovery, recoveryErrorKind} from '../src/recovery.mjs';

const EXITING = {status: 1, stdout: '', stderr: 'server exited unexpectedly\n'};
const NO_SERVER = {status: 1, stdout: '', stderr: 'no server running on /tmp/tmux-501/x\n'};
const LOST = {status: 1, stdout: '', stderr: 'lost server\n'};
const pane = pid => ({status: 0, stdout: `${pid}\t0\t123\n`, stderr: ''});
const listed = pid => ({status: 0, stdout: `${pid}\t0\t123\tkadan-lead\n`, stderr: ''});

// answers: tmux가 차례로 줄 답. 다 쓰면 실패한다(정해진 횟수보다 더 묻지 않는지 본다).
function fixture(answers) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'exit-'));
  const entries = [{kind: 'start', floor: 'tmux', role: 'lead', session: 'kadan-lead', t: '2026-01-01T00:00:00Z',
    cwd: home, cmd: 'agent', panePid: '20', by: 'owner', rottieTerminalId: 'old'}];
  const queue = [...answers], pauses = [], created = [];
  let asked = 0;
  const deps = {home, entries, read: () => entries, pause: ms => pauses.push(ms),
    tmux: () => { asked += 1; assert.ok(queue.length, 'tmux를 정해진 횟수보다 더 불렀다'); return queue.shift(); },
    create: options => { created.push(options); return {panePid: '30'}; },
    record: entry => entries.push({...entry, t: '2026-01-02T00:00:00Z'}),
    spawn: () => ({status: 0, stdout: JSON.stringify({ok: true, result: {terminal: {id: 'new'}}})})};
  return {home, entries, deps, pauses, created, asked: () => asked};
}
const outcome = run => { try { return {ok: run()}; } catch (error) { return {kind: recoveryErrorKind(error), message: error.message}; } };

test('단건 조회: 서버가 꺼지는 순간의 답이면 한 번만 다시 묻고 두 번째 답을 지금 규칙으로 읽는다', () => {
  const gone = fixture([EXITING, NO_SERVER]);
  assert.equal(inspectRecovery({terminal: 'old'}, gone.deps).sessionCreated, null);
  assert.deepEqual([gone.asked(), gone.pauses.length], [2, 1]);
  assert.ok(gone.pauses[0] > 0 && gone.pauses[0] <= 100, '짧게 기다린다');
  const back = fixture([EXITING, pane('20')]);
  assert.equal(inspectRecovery({terminal: 'old'}, back.deps).sessionCreated, '123');
});

test('단건 조회: 다시 물어도 같은 답이거나 다른 오류면 서버 없음으로 보지 않고 unavailable이다', () => {
  for (const second of [EXITING, LOST]) {
    const f = fixture([EXITING, second]);
    const failed = outcome(() => inspectRecovery({terminal: 'old'}, f.deps));
    assert.equal(failed.kind, 'unavailable');
    assert.match(failed.message, /카단 tmux 조회 실패/);
    assert.equal(f.asked(), 2);
  }
  // 그 밖의 실패와, 문구가 섞인 다른 답은 지금처럼 한 번만 묻는다.
  for (const only of [LOST, {...EXITING, stderr: 'warning\nserver exited unexpectedly'}]) {
    const f = fixture([only]);
    assert.equal(outcome(() => inspectRecovery({terminal: 'old'}, f.deps)).kind, 'unavailable');
    assert.deepEqual([f.asked(), f.pauses.length], [1, 0]);
  }
});

test('묶음 조회: 항목 수와 상관없이 서버 전체에 한 번만 다시 묻는다', () => {
  const items = [{terminal: 'old'}, {terminal: 'old', panePid: '20'}, {terminal: 'old'}];
  const batch = f => inspectRecoveryBatch({schemaVersion: 1, items}, f.deps).map(row => row.ok ? row.result.sessionCreated : row.error.kind);
  const back = fixture([EXITING, listed('20')]);
  assert.deepEqual(batch(back), ['123', '123', '123']);
  assert.deepEqual([back.asked(), back.pauses.length], [2, 1]);
  const gone = fixture([EXITING, NO_SERVER]);
  assert.deepEqual(batch(gone), [null, 'unavailable', null]);
  const still = fixture([EXITING, EXITING]);
  assert.deepEqual(batch(still), ['unavailable', 'unavailable', 'unavailable']);
  assert.equal(still.asked(), 2);
});

test('복원: 서버 종료 직후에도 한 번에 되고, 끝까지 모르면 세션도 요청 기록도 만들지 않는다', () => {
  const flags = f => ({context: JSON.stringify(inspectRecovery({terminal: 'old'}, {...f.deps, tmux: () => pane('20')})),
    command: 'agent --resume exact', 'rottie-bin': '/fixture/rottie', 'allow-reuse': 'false'});
  const ok = fixture([EXITING, NO_SERVER, pane('30'), pane('30')]);
  assert.equal(restoreRecovery(flags(ok), ok.deps).context.panePid, '30');
  assert.equal(ok.created.length, 1);
  const unsure = fixture([EXITING, EXITING]);
  assert.throws(() => restoreRecovery(flags(unsure), unsure.deps), /카단 tmux 조회 실패: server exited unexpectedly/);
  assert.equal(unsure.created.length, 0);
  assert.equal(unsure.entries.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(unsure.home, 'recovery')).filter(name => name.endsWith('.json')), []);
});
