import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {prepareServerRestore, finishServerRestore,
  restoreCandidates, serverState} from '../src/server-restore.mjs';
import {restoreCommand, parseRestoreCommand} from '../src/server-restore-command.mjs';
import {runServerRestoreCycle} from '../src/server-restore-cycle.mjs';
import {writeServerSessions} from '../src/server-sessions.mjs';
import {commandWords, launchIdentityOf} from '../src/ai-identity.mjs';
import {describeStartCmd} from '../src/cli-start-support.mjs';
import {finishRevive} from '../src/revive.mjs';

const NOW = Date.parse('2026-11-09T00:00:00Z');
const ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = '11111111-2222-3333-4444-555555555555';
const MISSING = {status: 1, stderr: 'no server running on /tmp/fake-socket'};

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-restore-'));
  const home = path.join(root, 'home'), cwd = path.join(root, 'repo');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const projectsDir = path.join(root, 'projects');
  const start = (role = 'test-lead', profile = 'conductor', more = {}) => ({
    kind: 'start', t: new Date(NOW - 60_000).toISOString(), role, session: `kadan-${role}`,
    floor: 'tmux', roleProfile: profile, cmd: `claude --resume ${ID} --model test '옛 첫 지시'`, cwd, ...more,
  });
  const entries = [start('test-super', 'super'), start()];
  const options = {home, now: NOW, id: OTHER, projectsDir, listSessions: () => MISSING,
    read: () => entries, hierarchy: () => ({}), bootTime: () => NOW - 3600_000};
  const snapshot = (now = NOW - 1000, sessions = entries.map(e => e.session)) =>
    writeServerSessions(home, sessions, now);
  snapshot();
  const calls = {starts: [], sends: [], notices: [], records: []};
  const ops = {
    startRole: (item, id) => { calls.starts.push({item, id}); return {hidden: false}; },
    send: (role, message) => calls.sends.push({role, message}),
    notify: message => calls.notices.push(message), record: entry => calls.records.push(entry),
  };
  const transcript = (id, role, mtime = NOW - 1000, prefix = '') => {
    const dir = path.join(projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, prefix + JSON.stringify({message: `수신 역할: ${role}; 안내`}) + '\n');
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
    return file;
  };
  return {home, cwd, projectsDir, start, entries, options, calls, ops, transcript, snapshot};
}

test('서버 없음: 관찰된 감독만 복원, 시작 전 1통·결과 1통·역할 안내 각각 1통', () => {
  const f = fixture();
  f.entries.push(f.start('감독이라는이름-worker', 'worker'), f.start('test-review', 'reviewer'));
  f.entries.push(f.start('비서', 'secretary'));
  f.snapshot();
  const original = f.ops.startRole;
  f.ops.startRole = (...args) => {
    assert.deepEqual(f.calls.notices, ['서버 통째 종료 감지 — 감독 2명 복원 시작']);
    return original(...args);
  };
  const event = finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(x => x.item.role), ['test-super', 'test-lead']);
  assert.ok(f.calls.starts.every(x => !x.item.command.includes('옛 첫 지시') && x.id === OTHER));
  assert.deepEqual([f.calls.records.length, f.calls.notices.length, f.calls.sends.length], [1, 2, 2]);
  assert.equal(event.candidateBasis, 'server-sessions-snapshot');
  assert.equal(event.by, 'autostart');
  assert.equal(event.reason, 'server-loss');
  assert.equal(event.restoreId, OTHER);
  assert.ok(f.calls.sends.every(x => x.message.includes('직전 명령')));
});

test('present + 손상 복원 상태: 기반 실행, 원장 조회 0, 매 주기 관찰 갱신·0600', () => {
  const f = fixture(); let base = 0, lists = 0;
  fs.writeFileSync(path.join(f.home, 'server-restore-state.json'), '{"attemptedAt":"bad"}');
  for (const now of [NOW, NOW + 60_000]) {
    const result = runServerRestoreCycle({...f.options, now,
      listSessions: () => { lists++; return {status: 0, stdout: 'kadan-test-super\npersonal\n'}; },
      read: () => assert.fail('정상 주기 원장 조회'),
      runBase: ({serverLoss}) => { assert.equal(serverLoss, false); base++; return 'base-result'; },
    }, f.ops);
    assert.equal(result, 'base-result');
    const file = path.join(f.home, 'server-sessions.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),
      {observedAt: new Date(now).toISOString(), sessions: ['kadan-test-super']});
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(base, 2); assert.equal(lists, 2);
  assert.equal(f.calls.starts.length + f.calls.notices.length, 0);
});

test('missing + 원장 예외: 기반 결과 유지, 사유 사건·중복 방지 키 알림 1통', () => {
  const f = fixture(); let base = 0; const keys = [];
  const notify = f.ops.notify;
  f.ops.notify = (message, options) => { keys.push(options.key); notify(message); };
  for (let cycle = 0; cycle < 2; cycle++) {
    assert.equal(runServerRestoreCycle({...f.options,
      runBase: ({serverLoss}) => { assert.equal(serverLoss, true); base++; return 17; },
      read: () => { assert.equal(base, cycle + 1); throw new Error('database is locked'); },
    }, f.ops), 17);
  }
  assert.equal(base, 2);
  assert.equal(f.calls.notices.length, 1, '이어지는 같은 사유는 OS 알림도 한 번');
  assert.equal(f.calls.records.length, 1);
  assert.match(keys[0], /^server-restore-error-/);
  assert.equal(f.calls.records[0].reason, 'server-restore-error');
  assert.equal(f.calls.records[0].detail, '복원 원장 조회 실패');
  f.snapshot(NOW + 3600_000);
  runServerRestoreCycle({...f.options, now: NOW + 3600_000, runBase: () => {},
    read: () => { throw new Error('database is locked'); }}, f.ops);
  assert.equal(f.calls.notices.length, 1, '한 시간이 지나도 다시 울리지 않는다');
  assert.equal(f.calls.records.length, 1);
});

test('unknown: 기반만 실행, 스냅숏 불변·복원·알림 없음, stderr 한 줄', () => {
  for (const result of [{status: 1, stderr: 'Permission denied'}, {status: null, error: new Error('timeout')},
    {status: 1, stderr: 'no server running on x\nother error'}]) {
    const f = fixture(), warnings = [];
    const file = path.join(f.home, 'server-sessions.json'), before = fs.readFileSync(file, 'utf8');
    let base = 0;
    runServerRestoreCycle({...f.options, listSessions: () => result,
      read: () => assert.fail('unknown 원장 조회'), warn: line => warnings.push(line),
      runBase: ({serverLoss}) => { assert.equal(serverLoss, false); base++; },
    }, f.ops);
    assert.equal(base, 1); assert.equal(warnings.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(f.calls.starts.length + f.calls.notices.length, 0);
  }
  assert.equal(serverState({status: 1,
    stderr: 'error connecting to /tmp/fake (No such file or directory)'}), 'missing');
});

test('관찰 뒤 재부팅·부팅 시각 불명: 시작 0, 수동 안내 1통', () => {
  for (const boot of [NOW - 500, NaN, -1]) {
    const f = fixture(); f.options.bootTime = () => boot;
    finishServerRestore(prepareServerRestore(f.options), f.ops);
    assert.equal(f.calls.starts.length, 0); assert.equal(f.calls.notices.length, 1);
    assert.match(f.calls.notices[0], /부팅|수동/);
  }
  // 부팅 후 15분이 지나 로그인해도, 부팅 전 관찰은 오래된 기록이므로 복원하지 않는다.
  const f = fixture(); f.snapshot(NOW - 20 * 60_000);
  f.options.bootTime = () => NOW - 15 * 60_000;
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.equal(f.calls.starts.length, 0); assert.match(f.calls.notices[0], /관찰 이후 재부팅/);
  assert.match(f.calls.notices[0], /수동:/);
});

test('거짓 죽음 경보는 무시, 관찰에 없는 오래된 명시 resume 감독은 제외', () => {
  const f = fixture();
  f.entries.push({kind: 'alert', role: 'test-super', alertKind: '죽음'});
  f.entries.push(f.start('test-old', 'conductor', {t: '2026-10-15T00:00:00Z'}));
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(x => x.item.role), ['test-super', 'test-lead']);
});

test('관찰 이후 stop만 제외, 이전 stop은 생존 관찰이 우선', () => {
  const f = fixture();
  f.entries.push({kind: 'stop', session: 'kadan-test-lead', t: new Date(NOW).toISOString()});
  f.entries.push({kind: 'stop', role: 'test-super', t: new Date(NOW - 2000).toISOString()});
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(x => x.item.role), ['test-super']);
});

// 잠재우기 PR-1(2026-12-03): 잠재움 줄(stop + sleep: true)도 관찰 이후의 stop이다 — 재부팅 뒤 잠든 역할을 되살리지 않는다.
test('관찰 이후 kadan sleep으로 재운 역할(잠재움 줄)은 복원에서 제외한다 — 평범한 stop과 같다', () => {
  const f = fixture();
  f.entries.push({kind: 'stop', role: 'test-lead', session: 'kadan-test-lead', t: new Date(NOW).toISOString(), sleep: true,
    conversation: '0197aaaa-1111-4222-8333-444455556666', conversationStart: 'digest', repoRoot: '/work/repo',
    sleepForced: ['owned-open-works'], sleepHeldWorks: [{key: 'demo/work', revision: 2}]});
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(x => x.item.role), ['test-super']);
});

test('프로필 없는 옛 start는 관계표의 자식 유무로 판정, 명시 worker·비서는 제외', () => {
  const f = fixture();
  const entries = [f.start('root'), f.start('middle'), f.start('leaf'),
    f.start('worker', 'worker'), f.start('비서')];
  for (const entry of entries) if (entry.role !== 'worker') delete entry.roleProfile;
  const parents = {root: '@user', middle: 'root', leaf: 'middle', worker: 'root', '비서': '@user', child: '비서'};
  const snapshot = f.snapshot(NOW - 1000, entries.map(e => e.session));
  assert.deepEqual(restoreCandidates(entries, parents, snapshot).map(x => [x.start.role, x.profile]),
    [['root', 'super'], ['middle', 'conductor']]);
});

test('시작 기록 없는 관찰 세션은 건너뜀 목록에 표시', () => {
  const f = fixture(); f.snapshot(NOW - 1000, ['kadan-test-no-start']);
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.equal(f.calls.starts.length, 0);
  assert.match(f.calls.notices[0], /test-no-start: skipped.*시작 기록 없음/);
});

test('스냅숏 없음·10분 초과·손상: 시작 없이 수동 확인 알림만', () => {
  for (const kind of ['missing', 'stale', 'corrupt']) {
    const f = fixture(), file = path.join(f.home, 'server-sessions.json');
    if (kind === 'missing') fs.renameSync(file, `${file}.saved`);
    if (kind === 'stale') f.snapshot(NOW - 600_001);
    if (kind === 'corrupt') fs.writeFileSync(file, 'bad');
    if (kind !== 'stale') f.options.read = () => assert.fail('유효한 관찰 없이 원장 읽음');
    finishServerRestore(prepareServerRestore(f.options), f.ops);
    assert.equal(f.calls.starts.length, 0); assert.equal(f.calls.notices.length, 1);
    assert.match(f.calls.notices[0], /수동/);
  }
});

test('revive stopped·손상 상태는 복원하지 않는다', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'revive-state.json'),
    JSON.stringify({targets: {'test-lead': {state: 'stopped'}}}));
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(x => x.item.role), ['test-super']);
  const g = fixture(); fs.writeFileSync(path.join(g.home, 'revive-state.json'), 'broken');
  finishServerRestore(prepareServerRestore(g.options), g.ops);
  assert.equal(g.calls.starts.length, 0);
});

test('시작 전 예약으로 60분 상한 보존, 같은 스냅숏은 중복 처리하지 않음', () => {
  const f = fixture(); prepareServerRestore(f.options);
  assert.equal(prepareServerRestore(f.options), null);
  f.options.now += 60_000; f.snapshot(NOW + 59_000);
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.equal(f.calls.starts.length, 0); assert.match(f.calls.notices[0], /60분/);
  f.options.now = NOW + 3600_000; f.snapshot(NOW + 3599_000);
  assert.equal(prepareServerRestore(f.options).attempted, true);
});

test('끄는 파일이면 복원 준비를 건너뜀', () => {
  const f = fixture(); fs.writeFileSync(path.join(f.home, 'server-restore.off'), '');
  f.options.read = () => assert.fail('꺼진 복원 조회');
  assert.equal(prepareServerRestore(f.options), null);
});

test('명시 resume ID·옵션은 보존하고 위치 프롬프트는 제거, 알 수 없는 문법은 거절', () => {
  const f = fixture();
  const run = cmd => commandWords(restoreCommand({...f.options,
    start: f.start('test-lead', 'conductor', {cmd})}).command);
  assert.deepEqual(run(`claude --model test --resume ${ID} '옛 첫 지시'`),
    ['claude', '--resume', ID, '--model', 'test']);
  assert.deepEqual(run(`codex resume ${ID} --model test -c 'x="y"' -- '옛 지시'`),
    ['codex', 'resume', ID, '--model', 'test', '-c', 'x="y"']);
  for (const cmd of ['codex --model test', `claude --unknown value --resume ${ID}`,
    `claude --resume ${ID} --fork-session`, `claude --resume ${ID} --add-dir a b`,
    `claude --resume ${ID} unquoted prompt`, `claude --resume ${ID}; echo hi`,
    `claude --resume ${ID} --model`, `claude --resume ${ID} --continue`]) {
    assert.throws(() => parseRestoreCommand(cmd), undefined, cmd);
  }
});

test('Claude 명시 ID가 없으면 정확한 역할 쌍반점 표시·7일·시작 이후 mtime 사용', () => {
  const f = fixture(); const start = f.start('test-lead', 'conductor', {cmd: 'claude --model test'});
  f.transcript(OTHER, 'test-lead-extra');
  assert.throws(() => restoreCommand({...f.options, start}), /대화 없음/);
  const file = f.transcript(ID, 'test-lead', NOW - 1000, 'x'.repeat(65530));
  const result = restoreCommand({...f.options, start});
  assert.deepEqual(result.transcript, {id: ID, path: file, mtime: NOW - 1000});
  f.transcript(OTHER, 'test-lead');
  assert.throws(() => restoreCommand({...f.options, start}), /둘 이상/);
  for (const id of [ID, OTHER]) f.transcript(id, 'test-lead', NOW - 8 * 86400_000);
  assert.throws(() => restoreCommand({...f.options, start}), /대화 없음/);
  f.transcript(ID, 'test-lead', NOW - 120_000);
  assert.throws(() => restoreCommand({...f.options, start}), /대화 없음/);
});

test('cwd 없음·codex 대화 ID 없음·Claude 일치 없음은 항목별 건너뜀', () => {
  const f = fixture();
  f.entries[0].cwd += '-gone'; f.entries[1].cmd = 'codex --model test';
  f.entries.push(f.start('test-no-match', 'conductor', {cmd: 'claude --model test'}));
  f.snapshot();
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.records[0].results.filter(x => x.result === 'skipped').length, 3);
  assert.equal(f.calls.records[0].results[0].reason, '작업 폴더 없음');
});

test('시작 실패는 재시도하지 않고 다음 역할 계속, 우편 실패는 시작 성공을 뒤집지 않음', () => {
  const f = fixture();
  f.ops.startRole = item => {
    f.calls.starts.push(item.role);
    if (item.role === 'test-super') throw new Error('start failure');
    return {hidden: true};
  };
  f.ops.send = () => { throw new Error('input rejected'); };
  finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.equal(f.calls.starts.length, 2);
  assert.deepEqual(f.calls.records[0].results.map(x => x.result), ['failed', 'started']);
  assert.match(f.calls.notices.at(-1), /kadan attach 'test-lead'/);
  assert.match(f.calls.notices.at(-1), /전달 실패/);
});

test('기반 실행 실패·원장 쓰기 실패는 성공으로 숨기지 않는다', () => {
  const f = fixture();
  assert.throws(() => runServerRestoreCycle({...f.options,
    runBase: () => { throw new Error('base failed'); },
    read: () => assert.fail('기반 실패 뒤 복원 시작')}, f.ops), /base failed/);
  assert.equal(f.calls.starts.length, 0);
  const g = fixture();
  assert.throws(() => finishServerRestore(prepareServerRestore(g.options), {...g.ops,
    record: () => { throw new Error('disk'); }}), /disk/);
  assert.equal(g.calls.notices.length, 1, '시작 전 안내만 있고 성공 결과 안내는 없음');
});

test('missing + 상한 상태 손상·사유 원장 쓰기 실패에도 기반 결과 유지와 오류 통지', () => {
  const f = fixture(), warnings = [];
  fs.writeFileSync(path.join(f.home, 'server-restore-state.json'), '{"attemptedAt":"bad"}');
  const result = runServerRestoreCycle({...f.options, runBase: () => 'base-ok',
    warn: line => warnings.push(line)}, {...f.ops, record: () => { throw new Error('disk'); }});
  assert.equal(result, 'base-ok'); assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.notices.length, 1);
  assert.match(f.calls.notices[0], /서버 복원 상한 상태 손상/);
  assert.deepEqual(warnings, ['서버 복원 실패 사유 원장 기록 실패']);
});

// 실제 finishRevive를 통과하여 보관된 조용한 알림과 기반 사건의 대응도 검증한다.
function baseRevival(f, {ring = false} = {}) {
  const notices = [], records = [];
  const runBase = ({deferNotices}) => {
    const original = {
      notify: (message, options) => { notices.push({message, ...options}); return {via: 'discord'}; },
      record: entry => records.push(entry),
    };
    const ops = deferNotices ? deferNotices(original) : original;
    if (ring) {
      ops.notify('감시기가 1시간 상한에 걸렸습니다', {ring: true});
      assert.equal(notices.length, 1, '울림은 복원 판단 전에 즉시 전달');
    }
    finishRevive({home: f.home, now: NOW, ops,
      pending: new Map(['비서', '대시보드'].map(target => [target, {count: 1, reason: '세션 없음'}])),
      results: {비서: 'started', 대시보드: 'started'}});
    return 'base-ok';
  };
  const byResult = result => records.filter(e => e.result === result);
  return {runBase, notices, records, started: () => byResult('started'), noticed: () => byResult('notice')};
}

test('기반 시작 기록은 요약 전에 바로 쓴다: 복원 도중 죽어도 남고, 알림 결과는 뒤에 새 줄로 덧붙인다', () => {
  const f = fixture(), base = baseRevival(f);
  const startRole = f.ops.startRole;
  let during = null;
  f.ops.startRole = (...args) => { during ??= base.records.map(e => [e.target, e.result]); return startRole(...args); };
  runServerRestoreCycle({...f.options, runBase: base.runBase}, f.ops);
  assert.deepEqual(during, [['비서', 'started'], ['대시보드', 'started']], '감독을 띄우기 전에 이미 원장에 있다');
  assert.deepEqual(base.records.map(e => [e.target, e.result]),
    [['비서', 'started'], ['대시보드', 'started'], ['비서', 'notice'], ['대시보드', 'notice']]);
  // 알림 결과 줄은 어느 시작 줄의 것인지 시각으로 가리키고, 되살린 횟수·이유를 다시 적지 않는다.
  assert.deepEqual(base.noticed().map(e => e.startedAt), base.started().map(e => e.t));
  assert.ok(base.noticed().every(e => e.kind === 'revive' && e.by === 'autostart' && e.count === undefined));
});

test('후보 0·off·같은 관찰: 요약 없이 기존 기반 알림·실제 영수증을 보존', () => {
  for (const kind of ['empty', 'off', 'same']) {
    const f = fixture();
    if (kind === 'empty') { f.entries.splice(0, 2, f.start('test-worker', 'worker')); f.snapshot(); }
    if (kind === 'off') fs.writeFileSync(path.join(f.home, 'server-restore.off'), '');
    if (kind === 'same') prepareServerRestore(f.options);
    const base = baseRevival(f);
    assert.equal(runServerRestoreCycle({...f.options, runBase: base.runBase}, f.ops), 'base-ok');
    assert.equal(base.notices.length, 2, kind);
    assert.ok(base.notices.every(n => n.ring === false));
    assert.deepEqual(base.started().map(e => [e.target, e.notice]), [['비서', undefined], ['대시보드', undefined]]);
    assert.deepEqual(base.noticed().map(e => [e.target, e.notice, e.noticeSummary]),
      [['비서', 'discord', undefined], ['대시보드', 'discord', undefined]]);
    assert.equal(f.calls.notices.length, 0);
  }
});

test('계획 있음: 기반 울림은 따로, 조용한 기반 결과는 요약과 실제 알림 결과에 연결', () => {
  for (const receipt of [{via: 'system'}, {via: 'none', reason: '알림 불가'}]) {
    const f = fixture(), base = baseRevival(f, {ring: true});
    f.ops.notify = message => { f.calls.notices.push(message); return receipt; };
    runServerRestoreCycle({...f.options, runBase: base.runBase}, f.ops);
    assert.equal(base.notices.length, 1, '울림 외 기반 알림은 결과 요약에 포함');
    assert.equal(f.calls.notices.length, 2);
    assert.match(f.calls.notices[1], /기반: 비서가 꺼져 있어 다시 띄웠습니다/);
    assert.match(f.calls.notices[1], /대시보드가 꺼져 있어 다시 띄웠습니다/);
    assert.equal(f.calls.notices[1].split('\n').filter(line => line.startsWith('기반:')).length, 1);
    assert.equal(f.calls.records[0].baseResults.length, 2);
    assert.equal(base.noticed().length, 2);
    assert.ok(base.noticed().every(e => e.notice === receipt.via && e.noticeSummary === OTHER));
    assert.equal(base.noticed()[0].noticeReason, receipt.reason);
  }
});

test('요약 전송 예외가 나면 보관한 기반 알림을 그대로 보내고 가짜 요약 영수증을 남기지 않음', () => {
  const f = fixture(), base = baseRevival(f);
  f.ops.notify = message => {
    if (message.startsWith('tmux 서버 전체')) throw new Error('notify failed');
    f.calls.notices.push(message);
  };
  runServerRestoreCycle({...f.options, runBase: base.runBase}, f.ops);
  assert.equal(base.notices.length, 2);
  assert.equal(base.noticed().length, 2);
  assert.ok(base.noticed().every(e => e.notice === 'discord' && e.noticeSummary === undefined));
});

test('처리 오류·낡은 관찰·재부팅에도 직전 감독 세션 이름을 알림과 사건에 보존', () => {
  for (const kind of ['error', 'stale', 'reboot']) {
    const f = fixture();
    f.entries.push(f.start('test-worker', 'worker')); f.snapshot();
    if (kind === 'error') fs.writeFileSync(path.join(f.home, 'server-restore-state.json'), 'bad');
    if (kind === 'stale') f.snapshot(NOW - 600_001);
    if (kind === 'reboot') f.options.bootTime = () => NOW - 500;
    runServerRestoreCycle({...f.options, runBase: () => {}}, f.ops);
    assert.equal(f.calls.starts.length, 0);
    const event = f.calls.records[0];
    assert.deepEqual(event.supervisorSessions, ['kadan-test-super', 'kadan-test-lead']);
    assert.match(f.calls.notices[0], /직전 감독 세션: kadan-test-super, kadan-test-lead/);
    assert.ok(!event.supervisorSessions.includes('kadan-test-worker'));
    f.snapshot(NOW, ['kadan-비서']);
    assert.deepEqual(event.supervisorSessions, ['kadan-test-super', 'kadan-test-lead']);
  }
});

test('원장 오류로 종류를 모르면 스냅숏의 세션 이름만 보존하고 감독이라고 추측하지 않음', () => {
  const f = fixture();
  runServerRestoreCycle({...f.options, runBase: () => {},
    read: () => { throw new Error('locked'); }}, f.ops);
  assert.equal(f.calls.records[0].supervisorSessions, null);
  assert.deepEqual(f.calls.records[0].observedSessions, ['kadan-test-super', 'kadan-test-lead']);
  assert.match(f.calls.notices[0], /역할 종류 확인 불가.*kadan-test-super, kadan-test-lead/);
  assert.doesNotMatch(f.calls.notices[0], /--resume|옛 첫 지시/);
});

// rename 대상이 디렉터리라 쓰기 실패. 권한·실제 디스크 장애 없이 재현.
function breakSnapshot(f) {
  const file = path.join(f.home, 'server-sessions.json');
  fs.renameSync(file, `${file}.saved`);
  fs.mkdirSync(file);
  return () => fs.renameSync(file, `${file}.broken`);
}
const presentCycle = (f, now, more = {}) => runServerRestoreCycle({...f.options, now,
  listSessions: () => ({status: 0, stdout: 'kadan-test-lead\n'}), read: () => assert.fail('정상 주기 원장 조회'),
  runBase: () => 'base-ok', ...more}, f.ops);

test('present 스냅숏 쓰기 실패: 이어지는 실패는 사건·알림 한 번, 다시 저장되면 한 번 더, 또 실패하면 새로 한 번', () => {
  const f = fixture(), options = [];
  const notify = f.ops.notify;
  f.ops.notify = (message, opts) => { options.push(opts); return notify(message); };
  const repair = breakSnapshot(f);
  // 한 시간이 넘게 이어져도 다시 울리지 않는다.
  for (const minute of [0, 1, 2, 61, 125]) assert.equal(presentCycle(f, NOW + minute * 60_000), 'base-ok');
  assert.deepEqual(f.calls.records.map(e => [e.kind, e.reason, e.result, e.detail]),
    [['revive', 'server-restore-error', 'save-failed', '서버 세션 목록 저장 실패']]);
  assert.equal(f.calls.notices.length, 1);
  assert.match(f.calls.notices[0], /^서버 세션 목록 저장 실패/);
  assert.doesNotMatch(f.calls.notices[0], /건너뜀/, '복원을 건너뛴 것이 아니다');
  repair();
  for (const minute of [126, 127]) presentCycle(f, NOW + minute * 60_000);
  assert.deepEqual(f.calls.records.map(e => e.result), ['save-failed', 'save-recovered']);
  assert.equal(f.calls.notices.length, 2);
  assert.match(f.calls.notices[1], /다시 저장/);
  assert.notEqual(options[0].key, options[1].key);
  fs.rmSync(path.join(f.home, 'server-sessions.json.saved'));
  breakSnapshot(f);
  presentCycle(f, NOW + 128 * 60_000);
  assert.deepEqual(f.calls.records.map(e => e.result), ['save-failed', 'save-recovered', 'save-failed']);
});

test('present 스냅숏 쓰기 실패: 운영처럼 now를 넘기지 않아도 지금 시각으로 사건·알림이 한 번씩이다', () => {
  const f = fixture(), repair = breakSnapshot(f), from = Date.now();
  for (let i = 0; i < 3; i++) presentCycle(f, undefined);
  repair();
  for (let i = 0; i < 2; i++) presentCycle(f, undefined);
  assert.deepEqual(f.calls.records.map(e => e.result), ['save-failed', 'save-recovered']);
  assert.ok(f.calls.records.every(e => Date.parse(e.t) >= from && Date.parse(e.t) <= Date.now()));
  assert.equal(f.calls.notices.length, 2);
});

test('present 스냅숏 쓰기 실패: 기록 도중 프로세스가 죽으면 표시가 남지 않아 다음 주기가 알린다', () => {
  const f = fixture();
  breakSnapshot(f);
  const cycle = new URL('../src/server-restore-cycle.mjs', import.meta.url).href;
  // 원장에 쓰기 직전에 죽은 것과 같다: 기록 함수가 아무것도 남기지 않고 프로세스를 끝낸다.
  const code = `const {runServerRestoreCycle}=await import(${JSON.stringify(cycle)});
runServerRestoreCycle({home:${JSON.stringify(f.home)},runBase(){},listSessions:()=>({status:0,stdout:'kadan-test-lead'})},
  {record(){process.exit(9)},notify(){}});`;
  const died = spawnSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8', timeout: 20_000});
  assert.equal(died.status, 9, died.stderr);
  for (const minute of [1, 2]) presentCycle(f, NOW + minute * 60_000);
  assert.deepEqual(f.calls.records.map(e => e.result), ['save-failed']);
  assert.equal(f.calls.notices.length, 1);
});

test('present 스냅숏 쓰기 실패: 표시 파일도 못 쓰면 조용히 넘기지 않고 알린다', () => {
  const f = fixture(), warnings = [];
  breakSnapshot(f);
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => {
    if (path.basename(String(file)).startsWith('server-sessions-save-failed'))
      throw Object.assign(new Error('full'), {code: 'ENOSPC'});
    return realWrite(file, ...rest);
  };
  try { presentCycle(f, NOW, {warn: line => warnings.push(line)}); } finally { fs.writeFileSync = realWrite; }
  assert.equal(f.calls.notices.length, 1);
  assert.equal(f.calls.records.length, 1);
  assert.equal(warnings.length, 1);
});

// 저장 실패도 원장 기록과 알림을 따로 센다(KDN-TODO-1181): 못 남긴 쪽만 다음 실패 주기에 보완하고, 회복은 실패를 남긴 쪽에만 남긴다.
test('저장 실패: 첫 원장 기록이나 첫 알림만 실패하면 다음 실패 주기에 그쪽만 한 번 보완한다', () => {
  for (const [name, first] of [['record', [0, 1]], ['notify', [1, 0]]]) {
    const f = fixture(), repair = breakSnapshot(f), warnings = [];
    const counts = () => [f.calls.records.length, f.calls.notices.length];
    failFirst(f, name, 1);
    presentCycle(f, NOW, {warn: line => warnings.push(line)});
    assert.deepEqual(counts(), first, name);
    assert.deepEqual(warnings, [`서버 세션 목록 저장 상태 ${name === 'record' ? '원장 기록' : '알림 전달'} 실패`]);
    for (const minute of [1, 2, 61, 125]) {
      presentCycle(f, minuteOf(minute));
      assert.deepEqual(counts(), [1, 1], name);
    }
    repair();
    for (const minute of [126, 127]) presentCycle(f, minuteOf(minute));
    assert.deepEqual(f.calls.records.map(e => e.result), ['save-failed', 'save-recovered'], name);
    assert.equal(f.calls.notices.length, 2, name);
  }
});

test('저장 실패: 한쪽만 남긴 채 바로 풀리면 회복도 그쪽에만 남긴다', () => {
  for (const [name, results, notices] of [['record', [], 2], ['notify', ['save-failed', 'save-recovered'], 0]]) {
    const f = fixture(), repair = breakSnapshot(f);
    failFirst(f, name, 1);
    presentCycle(f, NOW, {warn: () => {}});
    repair();
    for (const minute of [1, 2]) presentCycle(f, minuteOf(minute));
    assert.deepEqual(f.calls.records.map(e => e.result), results, name);
    assert.equal(f.calls.notices.length, notices, name);
  }
});

test('저장 실패: 원장·알림이 모두 실패하면 표시를 만들지 않고 다음에 다시 남긴다. 남긴 적 없는 실패는 회복도 없다', () => {
  for (const recoverFirst of [false, true]) {
    const f = fixture(), repair = breakSnapshot(f);
    failFirst(f, 'record', 1); failFirst(f, 'notify', 1);
    presentCycle(f, NOW, {warn: () => {}});
    assert.equal(fs.existsSync(path.join(f.home, 'server-sessions-save-failed')), false);
    if (!recoverFirst) presentCycle(f, minuteOf(1));
    repair();
    presentCycle(f, minuteOf(2));
    assert.deepEqual(f.calls.records.map(e => e.result), recoverFirst ? [] : ['save-failed', 'save-recovered']);
    assert.equal(f.calls.notices.length, recoverFirst ? 0 : 2);
  }
});

const SAVE_MARK = 'server-sessions-save-failed';
const saveResults = f => f.calls.records.map(e => e.result);
const saveMarks = f => fs.readdirSync(f.home).filter(name => name.startsWith(SAVE_MARK));

// 실제 알림 함수(reviveOps.notify)는 실패해도 던지지 않고 {error}를 돌려준다.
test('저장 실패·복원 오류: 알림 함수가 오류를 돌려주면 전달 실패다. 다음 주기에 한 번 보완하고 회복도 남긴다', () => {
  for (const restore of [false, true]) {
    const f = fixture(), repair = restore ? () => {} : breakSnapshot(f), warnings = [], notify = f.ops.notify;
    const warn = line => warnings.push(line);
    let calls = 0;
    f.ops.notify = message => {
      if (++calls === 1) return {via: 'system', error: '시스템 알림 실패(주입)', reason: ''};
      notify(message);
      return {via: 'system', error: null, reason: ''};
    };
    const failing = minute => restore ? missingCycle(f, minuteOf(minute), {read: locked, warn})
      : presentCycle(f, minuteOf(minute), {warn});
    const counts = () => [f.calls.records.length, f.calls.notices.length];
    failing(0);
    assert.deepEqual(counts(), [1, 0]);
    assert.deepEqual(warnings, [`${restore ? '서버 복원 실패 사유' : '서버 세션 목록 저장 상태'} 알림 전달 실패`]);
    for (const minute of [1, 2]) failing(minute);
    assert.deepEqual(counts(), [1, 1], '못 보낸 알림만 한 번 보완한다');
    repair();
    for (const minute of [3, 4]) presentCycle(f, minuteOf(minute));
    assert.deepEqual(counts(), [2, 2], '회복은 원장과 알림에 한 번씩');
  }
});

test('저장 실패: 표시를 쓰다 디스크가 가득 차도 빈 표시가 남지 않아, 자리가 나면 못 남긴 원장을 보완한다', () => {
  const f = fixture(), repair = breakSnapshot(f), realWrite = fs.writeFileSync;
  failFirst(f, 'record', 1);
  fs.writeFileSync = (file, ...rest) => {
    if (!path.basename(String(file)).startsWith(SAVE_MARK)) return realWrite(file, ...rest);
    realWrite(file, ''); // 파일은 열렸고 쓰기에서 실패했다.
    throw Object.assign(new Error('full'), {code: 'ENOSPC'});
  };
  try { presentCycle(f, NOW, {warn: () => {}}); } finally { fs.writeFileSync = realWrite; }
  assert.deepEqual(saveMarks(f), [], '빈 표시도 임시 파일도 남지 않는다');
  for (const minute of [1, 2]) presentCycle(f, minuteOf(minute));
  assert.equal(fs.statSync(path.join(f.home, SAVE_MARK)).mode & 0o777, 0o600);
  repair();
  for (const minute of [3, 4]) presentCycle(f, minuteOf(minute));
  assert.deepEqual(saveResults(f), ['save-failed', 'save-recovered']);
});

test('저장 실패: 비었거나 깨진 표시는 남긴 것으로 보지 않고 다시 남긴 뒤 한 번으로 묶는다', () => {
  for (const broken of ['', '{', 'null', '2026-11-09', '{"recorded":"yes"}']) {
    const f = fixture(), repair = breakSnapshot(f), label = JSON.stringify(broken);
    fs.writeFileSync(path.join(f.home, SAVE_MARK), broken);
    for (const minute of [0, 1]) presentCycle(f, minuteOf(minute));
    assert.deepEqual([f.calls.records.length, f.calls.notices.length], [1, 1], label);
    repair();
    for (const minute of [2, 3]) presentCycle(f, minuteOf(minute));
    assert.deepEqual(saveResults(f), ['save-failed', 'save-recovered'], label);
  }
});

test('저장 실패: 표시 자리가 폴더라 읽지도 쓰지도 못하면 조용히 넘기지 않고 경고하며 계속 남긴다', () => {
  const f = fixture(), warnings = [];
  breakSnapshot(f);
  fs.mkdirSync(path.join(f.home, SAVE_MARK));
  for (const minute of [0, 1]) presentCycle(f, minuteOf(minute), {warn: line => warnings.push(line)});
  assert.deepEqual([f.calls.records.length, f.calls.notices.length], [2, 2]);
  assert.deepEqual(warnings, Array(2).fill('서버 세션 목록 저장 실패 표시 저장 실패'));
  assert.deepEqual(saveMarks(f), [SAVE_MARK], '임시 파일이 남지 않는다');
});

test('저장 실패: 옛 판이 시각만 적어 둔 표시는 이미 남긴 것으로 읽어 다시 울리지 않는다', () => {
  const f = fixture(), repair = breakSnapshot(f);
  fs.writeFileSync(path.join(f.home, 'server-sessions-save-failed'), new Date(NOW).toISOString() + '\n');
  presentCycle(f, minuteOf(1));
  assert.deepEqual([f.calls.records.length, f.calls.notices.length], [0, 0]);
  repair();
  presentCycle(f, minuteOf(2));
  assert.deepEqual(f.calls.records.map(e => e.result), ['save-recovered']);
});

// 감독 자동 복원 오류(KDN-TODO-1177): 이어지는 동안 사유마다 한 번, 풀리면 한 번.
const RESTORE_MARK = 'server-restore-failed';
const markOf = f => path.join(f.home, RESTORE_MARK);
const locked = () => { throw new Error('database is locked'); };
const minuteOf = minute => NOW + minute * 60_000;
// 서버가 없는 주기. 기반 결과가 그대로 나오는지(예외 없음)를 매번 함께 본다.
const missingCycle = (f, now, more = {}) => assert.equal(
  runServerRestoreCycle({...f.options, now, runBase: () => 'base-ok', ...more}, f.ops), 'base-ok');
const resultsOf = f => f.calls.records.map(e => [e.reason, e.result, e.detail]);
const ERROR = detail => ['server-restore-error', 'skipped', detail];
const LEDGER_ERROR = ERROR('복원 원장 조회 실패'), STATE_ERROR = ERROR('서버 복원 상한 상태 손상');
const RECOVERED = ['server-restore-error', 'restore-recovered', '감독 자동 복원 오류 풀림'];

test('복원 오류: 한 시간 넘게 이어져도 사건·알림 한 번, 서버가 돌아오면 회복 한 번, 또 나면 새로 한 번', () => {
  const f = fixture(), keys = [], notify = f.ops.notify;
  f.ops.notify = (message, options) => { keys.push(options.key); return notify(message); };
  let reads = 0;
  const read = () => { reads++; return locked(); };
  for (const minute of [0, 1, 2, 61, 125]) missingCycle(f, minuteOf(minute), {read});
  assert.equal(reads, 5, '복원은 전과 같이 주기마다 다시 시도한다');
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR]);
  assert.equal(f.calls.notices.length, 1);
  assert.equal(fs.statSync(markOf(f)).mode & 0o777, 0o600);
  for (const minute of [126, 127]) assert.equal(presentCycle(f, minuteOf(minute)), 'base-ok');
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, RECOVERED]);
  assert.equal(f.calls.notices[1], '감독 자동 복원 오류가 풀렸습니다. 아직 꺼져 있는 감독이 있는지 확인하세요');
  assert.notEqual(keys[0], keys[1]);
  for (const minute of [128, 129]) missingCycle(f, minuteOf(minute), {read});
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, RECOVERED, LEDGER_ERROR]);
  assert.equal(f.calls.notices.length, 3);
  assert.equal(f.calls.starts.length, 0);
});

test('복원 오류: 사유가 바뀌면 새 사유로 한 번, 두 사유가 번갈아 나도 더 쌓이지 않는다', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'server-restore-state.json'), 'bad');
  for (const minute of [0, 1]) missingCycle(f, minuteOf(minute), {read: locked});
  for (const minute of [2, 3]) missingCycle(f, minuteOf(minute));
  missingCycle(f, minuteOf(4), {read: locked});
  missingCycle(f, minuteOf(5));
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, STATE_ERROR]);
  assert.equal(f.calls.notices.length, 2);
  presentCycle(f, minuteOf(6));
  assert.deepEqual(resultsOf(f).slice(2), [RECOVERED], '사유가 둘이어도 회복은 한 번');
});

test('복원 오류: 서버가 없는 채로 복원 처리가 끝나면 회복 한 번 — 복원할 감독이 있을 때와 없을 때', () => {
  const some = fixture();
  missingCycle(some, NOW, {read: locked});
  for (const minute of [1, 2]) missingCycle(some, minuteOf(minute));
  assert.deepEqual(some.calls.records.map(e => e.result ?? e.reason), ['skipped', 'server-loss', 'restore-recovered']);
  assert.equal(some.calls.notices.filter(line => line.includes('풀렸습니다')).length, 1);
  assert.equal(some.calls.starts.length, 2, '감독마다 한 번만 띄운다');
  const empty = fixture();
  empty.entries.splice(0, 2, empty.start('test-worker', 'worker')); empty.snapshot();
  missingCycle(empty, NOW, {read: locked});
  for (const minute of [1, 2]) missingCycle(empty, minuteOf(minute));
  assert.deepEqual(resultsOf(empty), [LEDGER_ERROR, RECOVERED]);
});

test('복원 오류: 조회 불명·복원 끔·이미 처리한 관찰이라 건너뛴 주기는 회복이 아니다', () => {
  const f = fixture(), off = path.join(f.home, 'server-restore.off');
  missingCycle(f, NOW, {read: locked});
  missingCycle(f, minuteOf(1), {listSessions: () => ({status: null, error: new Error('timeout')}), warn: () => {}});
  fs.writeFileSync(off, '');
  missingCycle(f, minuteOf(2));
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR]);
  assert.ok(fs.existsSync(markOf(f)));
  fs.renameSync(off, `${off}.done`);
  missingCycle(f, minuteOf(3));
  assert.deepEqual(resultsOf(f).at(-1), RECOVERED);

  // 결과를 원장에 쓰다 실패하면 같은 관찰은 다시 처리하지 않는다. 그 건너뜀을 회복으로 읽지 않는다.
  const g = fixture(), record = g.ops.record;
  g.ops.record = entry => { if (entry.reason === 'server-loss') throw new Error('locked'); record(entry); };
  for (const minute of [0, 1, 2]) missingCycle(g, minuteOf(minute));
  assert.deepEqual(resultsOf(g), [ERROR('복원 처리 실패')]);
  presentCycle(g, minuteOf(3));
  assert.deepEqual(resultsOf(g).slice(1), [RECOVERED]);
});

test('복원 오류: 세션 목록 저장이 실패하는 주기에도 서버가 돌아왔으면 회복을 남긴다', () => {
  const f = fixture();
  missingCycle(f, NOW, {read: locked});
  breakSnapshot(f);
  presentCycle(f, minuteOf(1));
  assert.deepEqual(f.calls.records.map(e => e.result), ['skipped', 'restore-recovered', 'save-failed']);
});

test('복원 오류: 운영처럼 now를 넘기지 않아도 지금 시각으로 사건·알림이 한 번씩이다', () => {
  const f = fixture(), from = Date.now();
  f.snapshot(from - 1000);
  for (let i = 0; i < 3; i++) missingCycle(f, undefined, {read: locked});
  for (let i = 0; i < 2; i++) presentCycle(f, undefined);
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, RECOVERED]);
  assert.ok(f.calls.records.every(e => Date.parse(e.t) >= from && Date.parse(e.t) <= Date.now()));
  assert.equal(f.calls.notices.length, 2);
});

test('복원 오류: 기록·알림 도중 프로세스가 죽으면 표시가 남지 않아 다음 주기가 알린다', () => {
  const cycle = new URL('../src/server-restore-cycle.mjs', import.meta.url).href;
  for (const ops of ['{record(){process.exit(9)},notify(){}}', '{record(){},notify(){process.exit(9)}}']) {
    const f = fixture();
    const code = `const {runServerRestoreCycle}=await import(${JSON.stringify(cycle)});
runServerRestoreCycle({home:${JSON.stringify(f.home)},now:${NOW},runBase(){},read(){throw new Error('locked')},
  listSessions:()=>(${JSON.stringify(MISSING)})},${ops});`;
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8', timeout: 20_000});
    assert.equal(died.status, 9, died.stderr);
    assert.equal(fs.existsSync(markOf(f)), false);
    for (const minute of [1, 2]) missingCycle(f, minuteOf(minute), {read: locked});
    assert.deepEqual(resultsOf(f), [LEDGER_ERROR]);
    assert.equal(f.calls.notices.length, 1);
  }
});

test('복원 오류: 표시를 못 쓰면 경고하고 계속 알리며, 못 지우면 경고만 하고 회복을 되풀이하지 않는다', () => {
  const f = fixture(), warnings = [], warn = line => warnings.push(line);
  fs.mkdirSync(markOf(f)); // 표시 자리가 폴더라 읽기·쓰기·지우기가 모두 실패한다.
  for (const minute of [0, 1]) missingCycle(f, minuteOf(minute), {read: locked, warn});
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, LEDGER_ERROR]);
  assert.equal(f.calls.notices.length, 2);
  assert.deepEqual(warnings, Array(2).fill('감독 자동 복원 오류 표시 저장 실패'));
  assert.deepEqual(fs.readdirSync(f.home).filter(name => name.startsWith(`${RESTORE_MARK}.`)), [`${RESTORE_MARK}.tmp`],
    '임시 파일이 주기마다 쌓이지 않는다');
  for (const minute of [2, 3]) assert.equal(presentCycle(f, minuteOf(minute), {warn}), 'base-ok');
  assert.deepEqual(warnings.slice(2), Array(2).fill('감독 자동 복원 오류 표시 정리 실패'));
  assert.equal(f.calls.records.length, 2);
  assert.equal(f.calls.notices.length, 2);
});

// 부른 횟수가 fails 이하인 동안만 실패하는 함수로 바꾼다.
function failFirst(f, name, fails) {
  const real = f.ops[name];
  let calls = 0;
  f.ops[name] = (...args) => { if (++calls <= fails) throw new Error('database is locked'); return real(...args); };
}

test('복원 오류: 첫 원장 기록이나 첫 알림만 실패하면 다음 주기에 그쪽만 한 번 보완한다', () => {
  for (const [name, first] of [['record', [0, 1]], ['notify', [1, 0]]]) {
    const f = fixture(), warnings = [], counts = () => [f.calls.records.length, f.calls.notices.length];
    failFirst(f, name, 1);
    const cycle = minute => missingCycle(f, minuteOf(minute), {read: locked, warn: line => warnings.push(line)});
    cycle(0);
    assert.deepEqual(counts(), first, name);
    assert.deepEqual(warnings, [name === 'record' ? '서버 복원 실패 사유 원장 기록 실패' : '서버 복원 실패 사유 알림 전달 실패']);
    for (const minute of [1, 2, 61, 125]) { cycle(minute); assert.deepEqual(counts(), [1, 1], name); }
    for (const minute of [126, 127]) presentCycle(f, minuteOf(minute));
    assert.deepEqual(resultsOf(f), [LEDGER_ERROR, RECOVERED], name);
    assert.equal(f.calls.notices.length, 2, name);
  }
});

test('복원 오류: 원장·알림이 모두 실패하면 표시를 만들지 않고 다음 주기에 다시 남긴다. 남긴 적 없는 오류는 회복도 없다', () => {
  const f = fixture(), warnings = [], warn = line => warnings.push(line);
  failFirst(f, 'record', 1); failFirst(f, 'notify', 1);
  missingCycle(f, NOW, {read: locked, warn});
  assert.equal(warnings.length, 2);
  assert.equal(fs.existsSync(markOf(f)), false);
  missingCycle(f, minuteOf(1), {read: locked, warn});
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR]);
  assert.equal(f.calls.notices.length, 1);

  const g = fixture();
  failFirst(g, 'record', 1); failFirst(g, 'notify', 1);
  missingCycle(g, NOW, {read: locked, warn});
  assert.equal(presentCycle(g, minuteOf(1), {warn}), 'base-ok');
  assert.deepEqual([g.calls.records.length, g.calls.notices.length, warnings.length], [0, 0, 4]);
});

test('복원 오류: 복원이 꺼져 있으면 서버가 돌아와도 회복을 미루고 세션 목록만 저장한다', () => {
  const f = fixture(), off = path.join(f.home, 'server-restore.off');
  missingCycle(f, NOW, {read: locked});
  fs.writeFileSync(off, '');
  for (const minute of [1, 2]) {
    presentCycle(f, minuteOf(minute));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'server-sessions.json'))).observedAt,
      new Date(minuteOf(minute)).toISOString());
  }
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR]);
  assert.equal(f.calls.notices.length, 1);
  assert.ok(fs.existsSync(markOf(f)));
  fs.renameSync(off, `${off}.done`);
  for (const minute of [3, 4]) presentCycle(f, minuteOf(minute));
  assert.deepEqual(resultsOf(f), [LEDGER_ERROR, RECOVERED]);
  assert.equal(f.calls.notices.length, 2);
});

test('복원 오류: 남아 있던 임시 파일의 권한이 넓어도 표시 파일은 0600이다', () => {
  const f = fixture(), tmp = `${markOf(f)}.tmp`;
  fs.writeFileSync(tmp, '');
  fs.chmodSync(tmp, 0o644);
  missingCycle(f, NOW, {read: locked});
  assert.equal(fs.statSync(markOf(f)).mode & 0o777, 0o600);
});

test('복원 오류: 표시 파일 내용이 깨졌으면 숨기지 않고 다시 남긴 뒤 이어서 한 번으로 묶는다', () => {
  for (const broken of ['{', 'null', '[]', '"글자"', '{"복원 원장 조회 실패":null}']) {
    const f = fixture();
    fs.writeFileSync(markOf(f), broken);
    for (const minute of [0, 1]) missingCycle(f, minuteOf(minute), {read: locked});
    assert.deepEqual(resultsOf(f), [LEDGER_ERROR], broken);
    assert.equal(f.calls.notices.length, 1, broken);
  }
});

test('손실이 이어지는 같은 관찰은 원장을 읽기 전에 건너뛴다', () => {
  const f = fixture();
  let reads = 0;
  const read = () => { reads++; return f.entries; };
  assert.ok(prepareServerRestore({...f.options, read}));
  assert.equal(reads, 1);
  for (const minute of [1, 2]) {
    assert.equal(prepareServerRestore({...f.options, now: NOW + minute * 60_000,
      read: () => assert.fail('같은 관찰에서 원장 조회')}), null);
  }
  f.snapshot(NOW + 180_000);
  assert.ok(prepareServerRestore({...f.options, now: NOW + 181_000, read}), '새 관찰이면 다시 읽는다');
  assert.equal(reads, 2);
});

// 프리셋 분리 PR A 2라운드 수정(기대값 표 C3): --as(직접 지정)로 뜬 감독은 복원 전에 그 모델을 지금 설정으로 다시 검사한다.
function asFixture({blocked = [], roles = {conductor: {runner: 'claude', model: 'other'}}} = {}) {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 3, activePreset: 'A', presets: {A: {roles}},
    runners: {claude: {spawn: 'claude --model {model}', models: [{model: 'test', efforts: []}, {model: 'other', efforts: []}]}}, blocked}));
  const asCells = {launchSource: 'override', overrideKind: 'as', runnerChoice: {runner: 'claude', model: 'test'}, overrideReason: '오늘만', settingsRevision: 2};
  f.entries.length = 0;
  f.entries.push(f.start('test-super', 'super'), f.start('test-lead', 'conductor', asCells));
  f.snapshot();
  return f;
}

test('C3 서버 손실 복원: --as로 뜬 감독의 모델이 막혔으면 그 역할만 복원하지 않고 이유를 남기며, 다른 후보는 계속 복원한다', () => {
  const f = asFixture({blocked: [{model: 'test', roles: ['conductor'], reason: '띄운 뒤 막음'}]});
  const event = finishServerRestore(prepareServerRestore(f.options), f.ops);
  assert.deepEqual(f.calls.starts.map(call => call.item.role), ['test-super']);
  const lead = event.results.find(item => item.role === 'test-lead');
  assert.equal(lead.result, 'skipped');
  assert.match(lead.reason, /직접 지정\(--as\).*정책으로 막은 모델: test/);
  // 수동 안내도 막힌 모델의 저장 명령을 권하지 않는다.
  assert.doesNotMatch(lead.manual, /--cmd/);
  assert.match(lead.manual, /kadan start 'test-lead' --profile conductor/);
  assert.match(f.calls.notices.at(-1), /test-lead: skipped \(직접 지정\(--as\)/);
  assert.equal(event.results.find(item => item.role === 'test-super').result, 'started');
  // 설정값(프리셋의 감독 값)도 같은 막힌 모델이면(C2) 설정값으로 새로 띄우라고 하지 않고 설정을 바꾸라고 안내한다.
  const both = asFixture({blocked: [{model: 'test', reason: '띄운 뒤 막음'}], roles: {conductor: {runner: 'claude', model: 'test'}}});
  const second = finishServerRestore(prepareServerRestore(both.options), both.ops).results.find(item => item.role === 'test-lead');
  assert.match(second.manual, /^설정값 모델도 막혀 있습니다 — 실행 모델 설정을 바꾸세요/);
  assert.doesNotMatch(second.manual, /kadan start/);
  assert.match(second.reason, /설정값 모델도 막혀 있습니다/);
});

test('C3 서버 손실 복원: --as 감독의 모델이 막히지 않았으면 지금처럼 복원하고, 설정을 못 읽으면 그 역할은 복원하지 않는다', () => {
  const ok = asFixture();
  const event = finishServerRestore(prepareServerRestore(ok.options), ok.ops);
  assert.deepEqual(ok.calls.starts.map(call => call.item.role).sort(), ['test-lead', 'test-super']);
  assert.equal(event.results.every(item => item.result === 'started'), true);
  const broken = asFixture();
  fs.writeFileSync(path.join(broken.home, 'runner-settings.json'), '{깨진 파일');
  const second = finishServerRestore(prepareServerRestore(broken.options), broken.ops);
  assert.deepEqual(broken.calls.starts.map(call => call.item.role), ['test-super']);
  const unread = second.results.find(item => item.role === 'test-lead');
  assert.match(unread.reason, /직접 지정\(--as\).*다시 검사할 수 없다/);
  assert.match(unread.manual, /^실행 모델 설정을 읽을 수 있게 고친 뒤 새로 띄우세요/);
});

// ── PR A 3·4라운드 수정(기대값 표 D2 → E1): 사전 검사는 통과했는데 시작 단계가 막힌 모델로 거절한 경우도 "모델 막힘"으로 남긴다.
// 분류는 자식 start가 낸 구조화된 거절 사유로만 한다(부모가 설정을 다시 읽어 원인을 추정하지 않는다). 설정을 다시 읽는 곳은
// 수동 안내를 만드는 자리뿐이다: 자식이 막힘이라 했거나 그때 설정이 막혔으면 저장 명령 대신 대체 안내.
const BLOCK = {blocked: [{model: 'test', roles: ['conductor'], reason: '띄운 뒤 막음'}]};
const writeSettings = (home, {blocked = [], roles = {conductor: {runner: 'claude', model: 'other'}}} = {}) =>
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 4, activePreset: 'A', presets: {A: {roles}},
    runners: {claude: {spawn: 'claude --model {model}', models: [{model: 'test', efforts: []}, {model: 'other', efforts: []}]}}, blocked}));
const leadOf = event => event.results.find(item => item.role === 'test-lead');
const CHILD_REASON = '직접 지정(--as) 값(claude · test · 강도 없음)으로 다시 띄울 수 없다 — 정책으로 막은 모델: test — 자식이 본 그때의 막음 — 막힌 모델로는 복원하지 않는다';
// 자식 start가 표준 오류에 내는 기계가 읽는 한 줄(글자 그대로): KADAN_RESTORE_REFUSAL {"code":"as-model-blocked","reason":"…"}
const REFUSED_STDERR = `KADAN_RESTORE_REFUSAL ${JSON.stringify({code: 'as-model-blocked', reason: CHILD_REASON})}\n오류: ${CHILD_REASON}\n`;

test('E1 서버 손실 복원(결과 처리부): 시작 단계의 구조화된 모델 막힘은 사전 검사에서 막힌 것과 같은 결과 낱말·이유 코드·대체 안내로 남는다', () => {
  // 기준: 사전 검사에서 막힌 경우.
  const pre = asFixture(BLOCK);
  const expected = leadOf(finishServerRestore(prepareServerRestore(pre.options), pre.ops));
  assert.deepEqual([expected.result, expected.reasonCode], ['skipped', 'as-model-blocked']);
  // 사전 검사 통과 → 시작 단계가 거절. 복원 실행부가 던지는 모양 그대로: 이유 코드와 자식의 이유 글만 든다(안내는 들지 않는다).
  const f = asFixture();
  const plan = prepareServerRestore(f.options);
  assert.equal(plan.items.find(item => item.role === 'test-lead').result, undefined);
  writeSettings(f.home, BLOCK);
  f.ops.startRole = item => {
    if (item.role !== 'test-lead') return {hidden: false};
    throw Object.assign(new Error(CHILD_REASON), {restoreBlock: {code: 'as-model-blocked', reason: CHILD_REASON}});
  };
  const event = finishServerRestore(plan, f.ops);
  const lead = leadOf(event);
  assert.deepEqual([lead.result, lead.reasonCode, lead.reason], ['skipped', 'as-model-blocked', CHILD_REASON]);
  assert.equal(lead.manual, expected.manual.replace(pre.cwd, f.cwd));
  assert.doesNotMatch(lead.manual, /--cmd|--resume/);
  const notice = f.calls.notices.at(-1);
  assert.match(notice, /test-lead: skipped \(직접 지정\(--as\).*정책으로 막은 모델: test/);
  assert.doesNotMatch(notice, /test-lead'? --cmd/);
  assert.equal(event.results.find(item => item.role === 'test-super').result, 'started');
});

test('D2 서버 손실 복원: 다른 이유의 시작 실패는 지금처럼 일반 실패와 저장 명령 안내다', () => {
  const f = asFixture();
  f.ops.startRole = item => { if (item.role === 'test-lead') throw new Error('서버 복원 시작 기록 확인 실패'); return {hidden: false}; };
  const lead = leadOf(finishServerRestore(prepareServerRestore(f.options), f.ops));
  assert.deepEqual([lead.result, lead.reason, lead.reasonCode], ['failed', '역할 시작 실패 — 자동 재시도 없음', undefined]);
  assert.match(lead.manual, /kadan start 'test-lead' --cmd .* --profile conductor --reason server-restore --no-prompt/);
});

// 실제 복원 실행부(launchServerRole)에 가짜 자식을 꽂아 결과·알림까지 잇는다. 사전 검사는 네 칸 모두 통과한 상태에서 시작한다.
test('E1 (가)~(라) 서버 손실 복원: 분류는 자식이 낸 거절 사유로만, 저장 명령 안내는 안내를 만드는 그때의 설정으로 다시 검사한다', async () => {
  const {launchServerRole} = await import('../src/server-restore-runtime.mjs');
  const OTHER_STDERR = '오류: 별도 시작 실패\n';
  for (const [name, childRefuses, parentBlocked] of [['(가) 자식 막힘 + 부모 허용', true, false], ['(나) 자식 다른 실패 + 부모 막힘', false, true],
    ['(다) 자식 막힘 + 부모 막힘', true, true], ['(라) 자식 다른 실패 + 부모 허용', false, false]]) {
    const f = asFixture();
    const plan = prepareServerRestore(f.options);
    // 사전 검사 뒤 설정이 바뀐다(부모가 다시 본다면 보게 될 값).
    writeSettings(f.home, parentBlocked ? BLOCK : {});
    let runs = 0;
    const run = () => { runs++; return childRefuses ? {status: 2, stderr: REFUSED_STDERR} : {status: 1, stderr: OTHER_STDERR}; };
    f.ops.startRole = (item, id) => item.role === 'test-lead'
      ? launchServerRole({home: f.home, item, id, run, read: () => f.entries, window: () => null})
      : {hidden: false};
    const event = finishServerRestore(plan, f.ops);
    const lead = leadOf(event), notice = f.calls.notices.at(-1);
    assert.equal(runs, 1, name);
    // 분류: 자식의 신호만 따른다.
    assert.deepEqual([lead.result, lead.reasonCode], childRefuses ? ['skipped', 'as-model-blocked'] : ['failed', undefined], name);
    if (childRefuses) assert.match(lead.reason, /직접 지정\(--as\).*정책으로 막은 모델: test/, name);
    else assert.equal(lead.reason, '역할 시작 실패 — 자동 재시도 없음', name);
    // 수동 안내: 자식이 막힘이라 했거나 지금 설정이 막혔으면 저장 명령을 내지 않는다. 둘 다 아니면((라)) 지금처럼 저장 명령.
    const stored = !childRefuses && !parentBlocked;
    if (stored) {
      assert.match(lead.manual, /kadan start 'test-lead' --cmd .* --profile conductor --reason server-restore --no-prompt/, name);
      assert.match(notice, /--cmd/, name);
    } else {
      assert.match(lead.manual, /kadan start 'test-lead' --profile conductor — 설정값으로 새로 띄운다/, name);
      assert.doesNotMatch(lead.manual, /--cmd|--resume/, name);
      assert.doesNotMatch(notice, /--cmd/, name);
    }
    assert.equal(event.results.find(item => item.role === 'test-super').result, 'started', name);
  }
});

// TODO-1036: 앞붙임 환경 변수(이름=값)로 띄운 감독도 원래 띄운 그대로 복원한다. 값은 단언 실패 글에 싣지 않는다.
const ENV_PREFIXES = {
  하나: ['KT_VALUE=/a', ['KT_VALUE=/a']],
  '여럿·공백·한글': ["KT_VALUE=/a KT_DIR='/a b/한글'", ['KT_VALUE=/a', 'KT_DIR=/a b/한글']],
  작은따옴표: ['KT_VALUE="it' + "'" + 's"', ["KT_VALUE=it's"]],
  '빈 값·등호로 시작': ["KT_VALUE='' KT_DIR='=x'", ['KT_VALUE=', 'KT_DIR==x']],
};

test('앞붙임 환경 변수: claude·codex 복원 명령 맨 앞에 보존하고 셸·카단 판독이 같게 읽는다', () => {
  const f = fixture(), bin = path.join(f.home, 'bin'), out = path.join(f.home, 'out');
  fs.mkdirSync(bin);
  for (const name of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, name),
      '#!/bin/sh\nprintf \'%s|%s\' "$KT_VALUE" "$KT_DIR" > "' + out + '"\n', {mode: 0o700});
  }
  for (const [name, [prefix, want]] of Object.entries(ENV_PREFIXES)) {
    for (const [harness, cmd, rest] of [
      ['claude', "claude --resume " + ID + " --model test '옛 첫 지시'", ['claude', '--resume', ID, '--model', 'test']],
      ['codex', 'codex resume ' + ID + " --model test --model old -c 'x=\"y\"'",
        ['codex', 'resume', ID, '--model', 'test', '-c', 'x="y"']],
    ]) {
      const label = name + ' ' + harness;
      const {command} = restoreCommand({...f.options, start: f.start('test-lead', 'conductor', {cmd: prefix + ' ' + cmd})});
      assert.ok(JSON.stringify(commandWords(command)) === JSON.stringify([...want, ...rest]), label + ': 낱말');
      assert.deepEqual(launchIdentityOf(command), {ok: true, harness, model: 'test'}, label);
      const described = describeStartCmd(command);
      assert.deepEqual([described.harness, described.model, described.conversationRef], [harness, 'test', ID], label);
      const env = {PATH: bin + ':/usr/bin:/bin', KADAN_HOME: f.home};
      assert.equal(spawnSync('/bin/sh', ['-c', command], {env, cwd: f.cwd}).status, 0, label + ': 셸');
      const value = key => want.find(word => word.startsWith(key + '='))?.slice(key.length + 1) ?? '';
      assert.ok(fs.readFileSync(out, 'utf8') === value('KT_VALUE') + '|' + value('KT_DIR'), label + ': 셸이 넘긴 값');
    }
  }
});

// TODO-1109: zsh(맥 tmux 기본 셸)는 따옴표 없는 낱말 맨 앞의 =이름을 명령 경로로 풀다 실패해 명령 전체를 실행하지 않는다.
test('등호로 시작하는 옵션 값·환경 값: 감싸서 sh·zsh가 글자 그대로 읽고, 평범한 낱말의 글자는 그대로다', () => {
  const f = fixture(), bin = path.join(f.home, 'bin'), out = path.join(f.home, 'out');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nprintf \'%s\\n\' "$KT_VALUE" "$@" > "' + out + '"\n', {mode: 0o700});
  const env = {PATH: bin + ':/usr/bin:/bin', KADAN_HOME: f.home};
  for (const [value, text] of [['=kt-none', "'=kt-none'"], ['==', "'=='"], ['=', '='], ['key=value', 'key=value'], ['a==x', 'a==x']]) {
    for (const envValue of ['/a', '=kt-none', 'a:=kt-none']) {
      const {command} = restoreCommand({...f.options, start: f.start('test-lead', 'conductor',
        {cmd: `KT_VALUE='${envValue}' claude --resume ${ID} --model test --append-system-prompt '${value}'`})});
      assert.equal(command, `KT_VALUE='${envValue}' claude --resume ${ID} --model test --append-system-prompt ${text}`);
      for (const [shell, flag] of [['/bin/sh', '-c'], ['/bin/zsh', '-fc']]) {
        if (!fs.existsSync(shell)) continue;
        fs.writeFileSync(out, '');
        assert.equal(spawnSync(shell, [flag, command], {env, cwd: f.cwd}).status, 0, `${shell} ${envValue} ${value}`);
        assert.deepEqual(fs.readFileSync(out, 'utf8').split('\n').slice(0, -1),
          [envValue, '--resume', ID, '--model', 'test', '--append-system-prompt', value], `${shell} ${envValue} ${value}`);
      }
    }
  }
});

test('앞붙임 환경 변수: 셸이 푸는 글자·읽지 못하는 꼴·실행기 없음은 기존 문구로 거절하고 값을 드러내지 않는다', () => {
  const tail = ' claude --resume ' + ID + ' --model test';
  for (const [name, cmd] of Object.entries({
    달러: 'KT_VALUE=$KTSECRET' + tail, '따옴표 안 달러': "KT_VALUE='$KTSECRET'" + tail,
    백틱: "KT_VALUE='`KTSECRET`'" + tail, '명령 치환': 'KT_VALUE=$(KTSECRET)' + tail,
    '따옴표 짝': "KT_VALUE='KTSECRET" + tail, 줄바꿈: "KT_VALUE='KTSECRET\nb'" + tail,
    '실행기 없음': 'KT_VALUE=KTSECRET', '이름 꼴': '1BAD=KTSECRET' + tail, '옵션 꼴': '-X=KTSECRET' + tail,
    '이름째 따옴표': "'KT_VALUE=KTSECRET'" + tail,
  })) {
    assert.throws(() => parseRestoreCommand(cmd),
      error => error.message === '복원 명령의 실행기·인자 경계 불명', name);
  }
});

test('앞붙임 환경 변수: 띄우는 명령에만 싣고 알림·원장의 수동 안내에는 값을 싣지 않는다', () => {
  const cmd = "KT_VALUE='KTSECRET x' claude --resume " + ID + ' --model test';
  for (const failed of [true, false]) {
    const f = fixture();
    f.entries[1].cmd = cmd;
    f.snapshot();
    if (!failed) f.options.bootTime = () => NOW - 500; // 관찰 뒤 재부팅: 시작하지 않고 수동 안내만
    const plan = prepareServerRestore(f.options);
    const item = plan.items.find(each => each.role === 'test-lead');
    assert.ok(item.command?.includes('KTSECRET'), '띄우는 명령에는 있다');
    f.ops.startRole = () => { throw new Error('fixture'); };
    const event = finishServerRestore(plan, f.ops), lead = event.results.find(each => each.role === 'test-lead');
    assert.match(lead.manual, /^kadan read 'test-lead' — 대화 ID·작업 폴더 확인 뒤 start --cmd/);
    assert.equal(JSON.stringify([event, f.calls.notices, f.calls.records]).includes('KTSECRET'), false);
    assert.match(event.results.find(each => each.role === 'test-super').manual, /--cmd 'claude --resume/, '앞붙임 없는 안내는 그대로');
  }
});

// ---- 앞붙임 CLAUDE_CONFIG_DIR 아래 대화 폴더(KDN-TODO-1110) ----
// 합성 폴더만 쓴다. 값(폴더 이름 KTSECRET)은 단언 실패 글에도 싣지 않는다.
const NONE = '역할 표시가 있는 Claude 대화 없음', MANY = 'Claude 일치 대화 둘 이상';
function configFixture() {
  const f = fixture(), root = path.dirname(f.home), dir = path.join(root, 'KTSECRET dir');
  const slug = f.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  fs.mkdirSync(dir);
  const put = (projects, id, role = 'test-lead') => {
    fs.mkdirSync(path.join(projects, slug), {recursive: true});
    const file = path.join(projects, slug, `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({message: `수신 역할: ${role}; 안내`}) + '\n');
    fs.utimesSync(file, (NOW - 1000) / 1000, (NOW - 1000) / 1000);
  };
  const run = (value = dir, more = {}) => restoreCommand({...f.options, ...more,
    start: f.start('test-lead', 'conductor', {cmd: `CLAUDE_CONFIG_DIR='${value}' claude --model test`})});
  // 거절: 정해진 문구뿐이고 값이 없다.
  const refuses = (reason, value, label, more) => assert.throws(() => run(value, more),
    error => error.message === reason && !JSON.stringify([error.message, error.stack]).includes('KTSECRET'), label);
  return {...f, root, dir, slug, put, run, refuses, custom: path.join(dir, 'projects')};
}

test('CLAUDE_CONFIG_DIR: 그 폴더에만 있는 대화를 찾아 같은 앞붙임으로 잇는다(기본 폴더 유무와 상관없이)', () => {
  for (const withDefault of [false, true]) {
    const f = configFixture();
    f.put(f.custom, ID);
    if (withDefault) f.put(f.projectsDir, OTHER, '다른-역할');
    const found = f.run();
    assert.ok(found.command === `CLAUDE_CONFIG_DIR='${f.dir}' claude --resume ${ID} --model test`, `명령 ${withDefault}`);
    assert.equal('transcript' in found, false, '대화 파일 경로에는 값이 들어 있어 돌려주지 않는다');
  }
});

test('CLAUDE_CONFIG_DIR: 기본 폴더에만 있으면 전처럼 잇고, 두 폴더에 하나씩이면 둘 이상으로 거절한다', () => {
  const f = configFixture();
  f.put(f.projectsDir, ID);
  assert.ok(f.run().command.includes(`--resume ${ID} `), 'projects가 없는 폴더');
  fs.mkdirSync(f.custom);
  assert.ok(f.run().command.includes(`--resume ${ID} `), '빈 projects');
  f.put(f.custom, OTHER);
  f.refuses(MANY, f.dir, '다른 ID');
  const same = configFixture();
  same.put(same.projectsDir, ID); same.put(same.custom, ID);
  same.refuses(MANY, same.dir, '같은 ID라도 다른 파일이면 어느 것인지 모른다');
});

test('CLAUDE_CONFIG_DIR: 기본 대화 폴더와 같은 실제 폴더면 한 번만 센다(위쪽 경로가 링크여도)', () => {
  const f = configFixture();
  f.put(f.projectsDir, ID);
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'server-restore-up-')), up = path.join(outer, 'KTSECRET-up');
  fs.symlinkSync(path.dirname(f.root), up); // /tmp ↔ /private/tmp 꼴: 값 폴더 자체는 링크가 아니다
  for (const value of [f.root, `${f.root}/`, path.join(up, path.basename(f.root))]) {
    const found = f.run(value);
    assert.ok(found.command.includes(`--resume ${ID} `));
    assert.equal('transcript' in found, false);
  }
});

// 검수 6f9b9c5d-2: 기본 폴더와 같은 곳인지 먼저 보면 링크·소유자 확인을 건너뛴다.
test('CLAUDE_CONFIG_DIR: 기본 대화 폴더로 가는 링크·타인 소유 폴더도 거절한다', () => {
  const f = configFixture(), link = path.join(f.root, 'KTSECRET-link'), other = {uid: process.getuid() + 1};
  f.put(f.projectsDir, ID);
  fs.symlinkSync(f.root, link); // <링크>/projects = 기본 projectsDir
  fs.symlinkSync(f.projectsDir, f.custom);
  f.refuses(NONE, link, '값 폴더가 링크');
  f.refuses(NONE, f.dir, 'projects가 링크');
  f.refuses(NONE, f.root, '실제 폴더지만 타인 소유', other);
  f.refuses(NONE, link, '링크이고 타인 소유', other);
});

// 검수 6f9b9c5d-1: 경로 끝에 /나 /.이 붙으면 lstat이 링크를 따라간다.
test('CLAUDE_CONFIG_DIR: 끝 슬래시·점 조각으로 링크 확인을 비켜 가지 못하고, 실제 폴더의 끝·겹친 슬래시는 그대로 읽는다', () => {
  const f = configFixture(), link = path.join(f.root, 'KTSECRET-link');
  f.put(f.custom, ID);
  fs.symlinkSync(f.dir, link);
  for (const tail of ['', '/', '//', '/.', '/./', '/projects/..', '/../KTSECRET-link/'])
    f.refuses(NONE, link + tail, `링크 ${tail}`);
  for (const tail of ['/.', '/projects/..']) f.refuses(NONE, f.dir + tail, `실제 폴더 ${tail}`);
  f.refuses(NONE, '/', '루트');
  for (const value of [`${f.dir}/`, `${f.dir}//`, f.dir.replace('/KTSECRET', '//KTSECRET')])
    assert.ok(f.run(value).command.includes(`--resume ${ID} `), '실제 폴더');
});

test('CLAUDE_CONFIG_DIR: 조건에 안 맞는 폴더는 기본 폴더에 맞는 대화가 있어도 기존 문구로 거절한다', () => {
  const f = configFixture();
  f.put(f.projectsDir, OTHER); f.put(f.custom, ID);
  const file = path.join(f.root, 'KTSECRET-file'), link = path.join(f.root, 'KTSECRET-link');
  fs.writeFileSync(file, ''); fs.symlinkSync(f.dir, link);
  for (const [label, value] of Object.entries({'상대 경로': path.relative(process.cwd(), f.dir), 물결표: '~/KTSECRET', '빈 값': '',
    없음: path.join(f.root, 'KTSECRET-none'), 파일: file, '파일 아래': path.join(file, 'x'), '다른 폴더로 가는 링크': link}))
    f.refuses(NONE, value, label);
  f.refuses(NONE, f.dir, '타인 소유', {uid: process.getuid() + 1});
  for (const level of ['projects', 'slug']) { // 안쪽 폴더가 다른 곳으로 가는 링크
    const g = configFixture(), away = path.join(g.root, 'away');
    g.put(g.projectsDir, OTHER); g.put(away, ID);
    if (level === 'projects') fs.symlinkSync(away, g.custom);
    else { fs.mkdirSync(g.custom); fs.symlinkSync(path.join(away, g.slug), path.join(g.custom, g.slug)); }
    g.refuses(NONE, g.dir, level);
  }
});

test('CLAUDE_CONFIG_DIR: 셸처럼 뒤에 적은 값이 이기고, 명시 ID·codex 명령은 폴더를 보지 않는다', () => {
  const f = configFixture();
  f.put(f.custom, ID);
  const at = cmd => restoreCommand({...f.options, start: f.start('test-lead', 'conductor', {cmd})}).command;
  assert.ok(at(`CLAUDE_CONFIG_DIR=/none CLAUDE_CONFIG_DIR='${f.dir}' claude --model test`).includes(`--resume ${ID} `));
  assert.ok(at(`CLAUDE_CONFIG_DIR=none claude --resume ${OTHER} --model test`).includes(`--resume ${OTHER} `));
  assert.ok(at(`CLAUDE_CONFIG_DIR=none codex resume ${OTHER} --model test`).includes(`resume ${OTHER} `));
});

test('CLAUDE_CONFIG_DIR: 그 폴더의 파일을 읽지 못해도 오류 글에 경로가 없다', () => {
  const f = configFixture();
  f.put(f.custom, ID);
  fs.chmodSync(path.join(f.custom, f.slug, `${ID}.jsonl`), 0);
  f.refuses('Claude 대화 폴더 조회 실패', f.dir, '대화 파일 권한 없음');
});

test('CLAUDE_CONFIG_DIR 값은 알림·원장·우편·상태 파일·결과 어디에도 없다', () => {
  for (const [label, value, prepare] of [
    ['복원', null, f => f.put(f.custom, ID)],
    ['시작 실패', null, f => { f.put(f.custom, ID); f.ops.startRole = () => { throw new Error('fixture'); }; }],
    ['둘 이상', null, f => { f.put(f.custom, ID); f.put(f.projectsDir, OTHER); }],
    ['없는 폴더', '/none/KTSECRET', () => {}],
    ['읽을 수 없는 폴더', null, f => { f.put(f.custom, ID); fs.chmodSync(path.join(f.custom, f.slug), 0); }],
    ['읽을 수 없는 대화 파일', null, f => { f.put(f.custom, ID); fs.chmodSync(path.join(f.custom, f.slug, `${ID}.jsonl`), 0); }],
    ['값이 기본 폴더의 위', 'root', f => f.put(f.projectsDir, ID)],
  ]) {
    const f = configFixture();
    prepare(f);
    f.entries[1] = f.start('test-lead', 'conductor', {cmd: `CLAUDE_CONFIG_DIR='${value === 'root' ? f.root : value ?? f.dir}' claude --model test`});
    f.snapshot();
    const plan = prepareServerRestore(f.options), event = finishServerRestore(plan, f.ops);
    const slugDir = path.join(f.custom, f.slug);
    if (fs.existsSync(slugDir)) fs.chmodSync(slugDir, 0o700);
    const lead = event.results.find(each => each.role === 'test-lead');
    assert.equal(lead.result, {복원: 'started', '시작 실패': 'failed', '값이 기본 폴더의 위': 'started'}[label] ?? 'skipped', label);
    const files = fs.readdirSync(f.home).map(name => path.join(f.home, name)).filter(file => fs.statSync(file).isFile())
      .map(file => fs.readFileSync(file, 'utf8'));
    const out = JSON.stringify([event, f.calls.notices, f.calls.records, f.calls.sends, files]);
    assert.equal(out.includes('KTSECRET'), false, label);
    if (value === 'root') assert.equal(JSON.stringify(lead).includes(path.join(f.root, 'projects')), false, label);
  }
});
