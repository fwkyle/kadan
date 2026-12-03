// 프리셋 분리 PR 4 "이주 명령": kadan runners migrate가 운영 꼴 설정 파일(machine 칸 없음)을 기계 공통 자리로 나누고,
// --undo가 지금 기계 공통 값을 프리셋에 다시 적는다. 기대값 표 M1~M12(시험 이름의 행 번호. M11 새 설치는 runner-settings.test.mjs,
// M5의 Autopilot 가드 쪽은 runners-quote.test.mjs).
// 운영에 닿지 않게: 설정·원장은 격리 홈, 감시기 프로세스 목록과 대시보드 응답은 주입한 가짜다. 주입을 빠뜨린 호출은 기본 의존을
// 타지 않고 던진다(시험 홈에는 floor가 없다). 실물 CLI 시험은 격리 tmux 소켓과 아무도 듣지 않는 포트를 쓴다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {readSettings} from '../src/runner-settings.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {buildCycleEntry} from '../src/watch-cycle.mjs';
import {restartRole} from '../src/restart.mjs';
import {c, collect, homeWith, opsShaped} from './helpers/runner-slots-fixture.mjs';

const CLI = new URL('../src/cli.mjs', import.meta.url).pathname;
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'], FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];
const REVISION = 121, SUPER = 'x-슈퍼감독', QUOTE = '기계 공통 자리로 나눠 줘';
const NOW = Date.now(), at = minutesAgo => new Date(NOW - minutesAgo * 60_000).toISOString();
const fileText = home => fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8');
const fileJson = home => JSON.parse(fileText(home));
const settingsEvents = home => readLedger(home).filter(entry => entry.kind === 'runner-settings');
const listing = home => fs.readdirSync(home).sort();
const backupFile = (home, revision = REVISION) => path.join(home, `runner-settings.before-machine.r${revision}.json`);

// 조건이 모두 통과하는 가짜 바깥 상태: 감시기 없음, 대시보드 꺼짐(읽으면 던진다).
const clear = (over = {}) => ({now: NOW, watchProcesses: () => [], ...over,
  dashboard: {alive: () => false, read: () => { throw new Error('꺼진 대시보드를 읽으면 안 된다'); }, ...over.dashboard}});
function run(home, flags, {by = '사람', migrate = clear(), record} = {}) {
  return runnersCommand(['migrate'], flags, {home, by, migrate,
    record: record ?? (entry => appendLedger({...entry, t: new Date().toISOString()}, home))});
}
const attempt = (...args) => { try { return {result: run(...args)}; } catch (error) { return {error}; } };
const WRITE = {revision: REVISION, reason: '시험 이주'};
// 역할 세션의 시작 기록(마지막 시작 기록의 프로필이 super인지가 판정 재료다).
const started = (home, role, roleProfile) => appendLedger({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid: '10',
  cmd: 'claude --model claude-t-opus --effort high', roleProfile, t: at(30)}, home);
// 감시기 주기 기록을 실제 길(buildCycleEntry + 원장)로 쓴다.
const cycle = (home, {pid, minutesAgo, runnerSlots}) => appendLedger({...buildCycleEntry({pid, hierarchyPath: '/h.json', judge: true,
  runtime: {commit: 'a'.repeat(40), dirty: false, startedAt: at(600), ...(runnerSlots === undefined ? {} : {runnerSlots})}}), t: at(minutesAgo)}, home);
const migrated = (settings = opsShaped()) => { const home = homeWith(settings, 'kadan-migrate-'); run(home, WRITE); return home; };

test('M1 migrate --dry-run: 쓰지 않고 무엇이 어디로 가는지와 앞선 조건의 통과·거절을 낸다', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  const before = {files: listing(home), text: fileText(home)};
  const out = run(home, {'dry-run': true});
  // 홈 전체가 그대로다: 설정 바이트·파일 목록(백업·잠금 흔적 없음)·원장.
  assert.deepEqual({files: listing(home), text: fileText(home)}, before);
  assert.deepEqual(readLedger(home), []);
  assert.equal(out.dryRun, true);
  assert.deepEqual([out.revision, out.plan.from.preset, out.plan.from.revision], [REVISION, 'B', REVISION]);
  const active = opsShaped().presets.B;
  // 어디로 가는가: 활성 프리셋의 다섯 자리와 대체 후보(super·watch·explain)가 machine으로.
  assert.deepEqual(out.plan.machine.roles, Object.fromEntries(FIVE.map(role => [role, active.roles[role]])));
  assert.deepEqual(out.plan.machine.fallback, {watch: active.fallback.watch});
  // 프리셋마다 지울 값: 다섯 프리셋 모두, 값 그대로.
  assert.deepEqual(Object.keys(out.plan.removed), Object.keys(opsShaped().presets));
  assert.deepEqual(out.plan.removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch);
  assert.deepEqual(out.plan.removed['비교-a'].fallback.explain, opsShaped().presets['비교-a'].fallback.explain);
  assert.equal(Object.keys(out.plan.removed.B.roles).every(role => FIVE.includes(role)), true);
  // 활성과 다른 값(이주하면 파일에서 사라지는 값) 목록.
  const differs = out.plan.differs.map(item => `${item.preset}:${item.slot}`);
  assert.ok(differs.includes('B-x:watch') && differs.includes('B-x:secretary') && differs.includes('비교-a:explain 대체 후보'), differs.join(' '));
  assert.equal(differs.some(text => text.startsWith('B:')), false, '활성 프리셋은 다른 값이 없다');
  // 앞선 조건 넷의 통과·거절과 이유.
  assert.deepEqual(Object.keys(out.checks), ['who', 'compare', 'watch', 'dashboard']);
  for (const check of Object.values(out.checks)) assert.deepEqual([check.ok, typeof check.reason], [true, 'string']);
  assert.equal(out.ready, true);
  // 거절되는 조건이 있으면 ready가 false이고 그 이유가 실린다. 그래도 쓰지 않는다.
  const blocked = run(homeWith({...opsShaped(), compare: {...opsShaped().compare, enabled: true}}, 'kadan-migrate-'), {'dry-run': true},
    {migrate: clear({dashboard: {alive: () => true, read: () => ({runtime: {runnerSlots: 2}})}})});
  assert.deepEqual([blocked.ready, blocked.checks.compare.ok, blocked.checks.dashboard.ok], [false, false, false]);
  assert.match(blocked.checks.compare.reason, /kadan runners compare off/);
  // --dry-run은 값 없이 쓴다. 값이 붙으면 읽기로 치지 않고 거절한다(쓰기로 넘어가지 않는다).
  for (const value of ['false', '0', 'true']) assert.match(attempt(home, {'dry-run': value, ...WRITE}).error?.message ?? '', /--dry-run은 값 없이 쓴다/);
  assert.deepEqual({files: listing(home), text: fileText(home)}, before);
});

test('M2 비교 모드가 켜져 있으면 이주·되돌리기 모두 저장 전에 거절한다', () => {
  const comparing = settings => ({...settings, compare: {...opsShaped().compare, enabled: true}});
  const home = homeWith(comparing(opsShaped()), 'kadan-migrate-'), text = fileText(home);
  assert.match(attempt(home, WRITE).error?.message ?? '', /비교 모드.*먼저 `kadan runners compare off`/);
  assert.equal(fileText(home), text);
  assert.deepEqual(listing(home).filter(name => name.includes('before-machine')), []);
  // 이주한 뒤 비교를 켠 파일의 되돌리기도 같다.
  const done = migrated();
  fs.writeFileSync(path.join(done, 'runner-settings.json'), JSON.stringify(comparing(fileJson(done))));
  const after = fileText(done);
  assert.match(attempt(done, {undo: true, revision: REVISION + 1, reason: '되돌리기'}).error?.message ?? '', /비교 모드.*먼저 `kadan runners compare off`/);
  assert.equal(fileText(done), after);
});

test('M3 감시기 확인: 지금 살아 있는 감시기(PID·시작 시각)의 주기 기록에 기계 공통 읽기 표시가 있어야 통과한다', () => {
  const live = {pid: 9, startedAt: at(20)};
  const check = (prepare, processes) => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    prepare?.(home);
    const migrate = clear({watchProcesses: typeof processes === 'function' ? processes : () => processes});
    return {home, dry: run(home, {'dry-run': true}, {migrate}).checks.watch, write: attempt(home, WRITE, {migrate})};
  };
  const refused = (name, got, pattern) => {
    assert.equal(got.dry.ok, false, name);
    assert.match(got.dry.reason, pattern, name);
    assert.match(got.write.error?.message ?? '', pattern, name);
    assert.equal(fileJson(got.home).machine, undefined, name);
  };
  // (가) 옛 PID의 표시 있는 기록 + 지금 살아 있는 새 PID의 기록 없음 → 거절
  refused('(가)', check(home => cycle(home, {pid: 5, minutesAgo: 30, runnerSlots: 1}), [live]), /주기 기록 없음/);
  // (나) 살아 있는 PID·시작 시각과 같은 기록의 표시 ≥ 1 → 통과
  const pass = check(home => { cycle(home, {pid: 5, minutesAgo: 30}); cycle(home, {pid: 9, minutesAgo: 3, runnerSlots: 1}); }, [live]);
  assert.equal(pass.dry.ok, true, pass.dry.reason);
  assert.equal(pass.write.error, undefined);
  // 같은 PID라도 감시기 시작 전의 기록(PID 재사용)은 그 감시기의 것이 아니다.
  refused('(나-2)', check(home => cycle(home, {pid: 9, minutesAgo: 40, runnerSlots: 1}), [live]), /주기 기록 없음/);
  // (다) 살아 있는 PID 기록에 표시 없음 → 거절
  refused('(다)', check(home => cycle(home, {pid: 9, minutesAgo: 3}), [live]), /기계 공통.*표시가 없/);
  // (라) 재시작 직후 첫 기록 전 → 통과 아님(잠시 뒤 다시)
  refused('(라)', check(home => cycle(home, {pid: 5, minutesAgo: 30, runnerSlots: 1}), [{pid: 9, startedAt: at(1)}]), /첫 주기 기록.*잠시 뒤/);
  // (마) 감시기 프로세스 없음 → 통과(주기 기록이 있어도 보지 않는다)
  const none = check(home => cycle(home, {pid: 5, minutesAgo: 30}), []);
  assert.equal(none.dry.ok, true);
  assert.equal(none.write.error, undefined);
  // 모르는 것은 "없음"으로 치지 않는다: 둘 이상·시작 시각 모름·프로세스 조회 실패는 거절.
  refused('둘 이상', check(home => cycle(home, {pid: 9, minutesAgo: 3, runnerSlots: 1}), [live, {pid: 11, startedAt: at(20)}]), /감시기.*2개/);
  refused('시작 시각 모름', check(home => cycle(home, {pid: 9, minutesAgo: 3, runnerSlots: 1}), [{pid: 9, startedAt: null}]), /시작 시각/);
  refused('조회 실패', check(null, () => { throw new Error('프로세스 목록 조회 실패'); }), /감시기.*확인하지 못/);
});

test('M4 대시보드 확인: 살아 있는 대시보드의 요약 응답 runtime.runnerSlots가 이주에 필요한 단계(3) 이상이어야 통과한다', async () => {
  const {MIGRATE_DASHBOARD_LEVEL, RUNNER_SLOTS_LEVEL} = await import('../src/runner-slots.mjs');
  assert.equal(MIGRATE_DASHBOARD_LEVEL, 3);
  assert.equal(RUNNER_SLOTS_LEVEL, 2, '이 PR은 지금 코드의 단계를 올리지 않는다(화면 저장 PR이 3으로 올린다)');
  const check = read => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    let reads = 0;
    const migrate = clear({dashboard: {alive: () => true, read: () => { reads++; return read(); }}});
    return {home, dry: run(home, {'dry-run': true}, {migrate}).checks.dashboard, write: attempt(home, WRITE, {migrate}), reads: () => reads};
  };
  // (가) 단계 ≥ 3 → 통과
  for (const level of [3, 4]) {
    const pass = check(() => ({runtime: {commit: 'b'.repeat(40), runnerSlots: level}}));
    assert.equal(pass.dry.ok, true, pass.dry.reason);
    assert.equal(pass.write.error, undefined);
    assert.equal(fileJson(pass.home).revision, REVISION + 1);
  }
  // (나) 단계 미달·칸 없음·숫자 단계가 아닌 값 → 거절. 지금 main(단계 2)으로 뜬 대시보드는 거절되는 것이 맞다.
  for (const runtime of [{runnerSlots: 2}, {runnerSlots: 1}, {}, {runnerSlots: '3'}, {runnerSlots: true}, null]) {
    const low = check(() => ({runtime}));
    assert.equal(low.dry.ok, false, JSON.stringify(runtime));
    assert.match(low.dry.reason, /대시보드.*단계/);
    assert.match(low.write.error?.message ?? '', /대시보드.*단계/);
    assert.equal(fileJson(low.home).machine, undefined);
  }
  // (다) 연결 실패·응답 해석 실패 → 거절
  for (const failure of [() => { throw new Error('connect ECONNREFUSED 127.0.0.1'); }, () => { throw new SyntaxError('Unexpected token'); }, () => 'not-json', () => null]) {
    const broken = check(failure);
    assert.equal(broken.dry.ok, false);
    assert.match(broken.dry.reason, /대시보드.*읽지 못/);
    assert.match(broken.write.error?.message ?? '', /대시보드.*읽지 못/);
  }
  // (라) 대시보드 프로세스 없음 → 통과(응답을 읽지 않는다)
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  assert.equal(run(home, {'dry-run': true}).checks.dashboard.ok, true);
  assert.equal(attempt(home, WRITE).error, undefined);
});

test('M4 요약 응답 읽기(기본 길): 127.0.0.1의 그 포트에 GET /api/dashboard/summary를 보내 JSON을 돌려주고, 연결 실패는 던진다', async () => {
  const {readDashboardSummary} = await import('../src/runner-migrate.mjs');
  // 가짜 대시보드는 다른 프로세스로 띄운다(읽기가 명령 프로세스를 멈추고 기다리므로 같은 프로세스의 서버는 답하지 못한다).
  const server = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const s = http.createServer((req, res) => {
      const ok = req.method === 'GET' && req.url === '/api/dashboard/summary';
      res.writeHead(ok ? 200 : 404, {'content-type': 'application/json'});
      res.end(JSON.stringify(ok ? {runtime: {commit: 'c'.repeat(40), runnerSlots: 3}, hit: req.url} : {error: 'no'}));
    });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
  `], {stdio: ['ignore', 'pipe', 'inherit']});
  try {
    const port = await new Promise((resolve, reject) => {
      server.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
      server.once('error', reject);
    });
    assert.deepEqual(readDashboardSummary(port), {runtime: {commit: 'c'.repeat(40), runnerSlots: 3}, hit: '/api/dashboard/summary'});
    server.kill();
    await new Promise(resolve => server.once('exit', resolve));
    // 아무도 듣지 않는 포트: 연결 실패로 던진다.
    assert.throws(() => readDashboardSummary(port), /대시보드 요약 응답/);
    const listeners = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {encoding: 'utf8'});
    assert.equal(listeners.stdout.trim(), '');
    console.log(`검증 서버 종료: PID ${server.pid}, 127.0.0.1:${port}, lsof LISTEN 없음`);
  } finally { server.kill(); }
});

test('M5 누가 치나: 사람은 --reason만, 역할 세션은 Autopilot과 무관하게 --quote가 있어야 하고 마지막 시작 기록의 프로필이 super여야 한다', () => {
  // 사람: 원문 없이.
  const human = homeWith(opsShaped(), 'kadan-migrate-');
  assert.equal(run(human, WRITE).revision, REVISION + 1);
  const [humanEvent] = settingsEvents(human);
  assert.deepEqual([humanEvent.by, humanEvent.reason, Object.hasOwn(humanEvent, 'quote'), Object.hasOwn(humanEvent, 'viaChat')], ['사람', '시험 이주', false, false]);
  assert.match(attempt(homeWith(opsShaped(), 'kadan-migrate-'), {revision: REVISION}).error?.message ?? '', /이유가 필요하다/);
  // 역할 세션(Autopilot 꺼짐): 원문이 없으면 슈퍼감독도 거절.
  const role = (prepare, flags, by = SUPER) => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    prepare?.(home);
    return {home, ...attempt(home, flags, {by}), dry: run(home, {'dry-run': true}, {by}).checks.who};
  };
  for (const quote of [undefined, '', '   ', true]) {
    const refused = role(home => started(home, SUPER, 'super'), {...WRITE, ...(quote === undefined ? {} : {quote})});
    assert.match(refused.error?.message ?? '', /--quote "<kyle 원문>"/, JSON.stringify(quote));
    assert.equal(fileJson(refused.home).machine, undefined);
  }
  // 슈퍼감독이 아닌 역할·시작 기록이 없는 역할은 원문이 있어도 거절(역할 이름으로 판정하지 않는다).
  const worker = role(home => started(home, 'x-작업자', 'worker'), {...WRITE, quote: QUOTE}, 'x-작업자');
  assert.match(worker.error?.message ?? '', /슈퍼감독.*만/);
  assert.equal(worker.dry.ok, false);
  const unknown = role(null, {...WRITE, quote: QUOTE});
  assert.match(unknown.error?.message ?? '', /시작 기록.*없/);
  const renamed = role(home => { started(home, SUPER, 'super'); started(home, SUPER, 'conductor'); }, {...WRITE, quote: QUOTE});
  assert.match(renamed.error?.message ?? '', /슈퍼감독.*만/, '마지막 시작 기록의 프로필을 본다');
  // 슈퍼감독 + 원문: 통과하고 사건에 원문·viaChat·쓴 역할이 남는다(지금 runners 쓰기와 같은 칸).
  const ok = role(home => started(home, SUPER, 'super'), {...WRITE, quote: QUOTE});
  assert.equal(ok.error, undefined);
  assert.equal(ok.dry.ok, true);
  const [event] = settingsEvents(ok.home);
  assert.deepEqual([event.action, event.by, event.quote, event.viaChat, event.reason], ['migrate', SUPER, QUOTE, true, '시험 이주']);
  // 되돌리기도 같은 규칙이다.
  const undoHome = migrated();
  started(undoHome, SUPER, 'super');
  assert.match(attempt(undoHome, {undo: true, revision: REVISION + 1, reason: '되돌리기'}, {by: SUPER}).error?.message ?? '', /--quote "<kyle 원문>"/);
  assert.equal(attempt(undoHome, {undo: true, revision: REVISION + 1, reason: '되돌리기', quote: QUOTE}, {by: SUPER}).error, undefined);
});

// 이주 앞뒤로 "지금 코드가 읽는 값"이 같은지 본다(PR 1의 collect). 대조에서 빼는 칸: 값이 어디서 왔는지 알리는 칸
// (preset·scope·settingsPreset·settingsScope)과 설정 버전(revision·settingsRevision), 그리고 설정 파일 자체를 싣는 화면 응답(screen·screenKeys·wallHtml).
const READ_SKIP = ['preset', 'scope', 'settingsPreset', 'settingsScope', 'revision', 'settingsRevision', 'screen', 'screenKeys', 'wallHtml'];
const stripped = value => Array.isArray(value) ? value.map(stripped)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !READ_SKIP.includes(key)).map(([key, item]) => [key, stripped(item)]))
    : value;

test('M6 이주: 저장 한 번·revision +1·백업, 활성 프리셋의 다섯 자리와 대체 후보가 machine으로 가고 모든 프리셋에서 지워진다', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  const original = fileText(home), before = opsShaped(), readBefore = stripped(collect(home));
  const out = run(home, WRITE);
  const after = fileJson(home);
  assert.deepEqual([out.revision, after.revision, out.migrated], [REVISION + 1, REVISION + 1, true]);
  // 백업: 원본 바이트 그대로, 권한 600. 통째 교체용이 아니라 참고용이다.
  assert.equal(fs.readFileSync(backupFile(home), 'utf8'), original);
  assert.equal(fs.statSync(backupFile(home)).mode & 0o777, 0o600);
  assert.equal(out.backup, backupFile(home));
  // machine: 활성 프리셋 B의 다섯 자리와 대체 후보(super·watch·explain 가운데 있는 것).
  assert.deepEqual(after.machine.roles, Object.fromEntries(FIVE.map(role => [role, before.presets.B.roles[role]])));
  assert.deepEqual(after.machine.fallback, {watch: before.presets.B.fallback.watch});
  assert.deepEqual([after.machine.migratedFrom.preset, after.machine.migratedFrom.revision], ['B', REVISION]);
  assert.ok(Number.isFinite(Date.parse(after.machine.migratedFrom.at)));
  // 모든 프리셋: 다섯 자리와 그 대체 후보가 없고 네 자리와 그 대체 후보·설명(label)은 그대로다.
  for (const [name, preset] of Object.entries(after.presets)) {
    for (const role of FIVE) assert.equal(Object.hasOwn(preset.roles, role) || Object.hasOwn(preset.fallback ?? {}, role), false, `${name} ${role}`);
    for (const role of FOUR) {
      assert.deepEqual(preset.roles[role], before.presets[name].roles[role], `${name} ${role}`);
      assert.deepEqual(preset.fallback?.[role], before.presets[name].fallback?.[role], `${name} ${role} 대체 후보`);
    }
    assert.equal(preset.label, before.presets[name].label);
  }
  // 다른 칸은 그대로다.
  for (const key of ['version', 'activePreset', 'runners', 'families', 'blocked', 'favorites', 'compare']) assert.deepEqual(after[key], before[key], key);
  // 이주 뒤 읽기 결과(다섯 자리·대체 후보·명령 글)가 이주 전 활성 프리셋 기준 결과와 같다.
  assert.deepEqual(stripped(collect(home)), readBefore);
  assert.deepEqual(settingsEvents(home).map(event => [event.action, event.revision]), [['migrate', REVISION + 1]]);
});

test('M6 이주: 활성 프리셋이 다른 파일·다섯 자리 일부가 빈 파일도 읽기 결과가 이주 전과 같다', () => {
  const partial = () => { const value = opsShaped(); delete value.presets.B.roles.explain; delete value.presets.B.roles.secretary; return value; };
  for (const [name, make] of [['활성 B-x', () => opsShaped('B-x')], ['설명 AI·비서가 빈 활성 프리셋', partial]]) {
    const home = homeWith(make(), 'kadan-migrate-');
    const readBefore = stripped(collect(home)), active = make().presets[make().activePreset];
    run(home, WRITE);
    const after = fileJson(home);
    assert.deepEqual(after.machine.roles, Object.fromEntries(FIVE.filter(role => active.roles[role]).map(role => [role, active.roles[role]])), name);
    assert.deepEqual(stripped(collect(home)), readBefore, name);
    // 활성 프리셋에서 비어 있던 자리는 다른 프리셋에 값이 있었어도 machine에 생기지 않는다(이주 전에도 쓰이지 않던 값이다).
    if (name.startsWith('설명')) assert.deepEqual(Object.keys(after.machine.roles), ['super', 'watch', 'senior']);
  }
});

test('M7 이주 사건: action migrate·scope machine·preset 칸 없음, before·after는 다섯 자리 한 벌, 프리셋마다 지운 값이 실린다', () => {
  const home = migrated(), before = opsShaped();
  const [event] = settingsEvents(home);
  assert.deepEqual([event.kind, event.action, event.scope, event.revision, event.reason], ['runner-settings', 'migrate', 'machine', REVISION + 1, '시험 이주']);
  assert.equal(Object.hasOwn(event, 'preset'), false, 'preset 칸은 null로도 두지 않는다');
  // before·after: {roles, fallback} 꼴이고 다섯 자리만 든다(화면이 칸으로 읽는 계약). 이주는 쓰이는 값을 바꾸지 않으므로 둘이 같다.
  const five = {roles: Object.fromEntries(FIVE.map(role => [role, before.presets.B.roles[role]])), fallback: {watch: before.presets.B.fallback.watch}};
  assert.deepEqual(event.before, five);
  assert.deepEqual(event.after, five);
  assert.deepEqual(event.after, {roles: fileJson(home).machine.roles, fallback: fileJson(home).machine.fallback});
  assert.deepEqual(event.from, {preset: 'B', revision: REVISION});
  // 프리셋마다 지운 값: 활성과 달랐던 값도 그대로 남는다(백업 파일 없이도 사건에서 찾을 수 있다).
  assert.deepEqual(Object.keys(event.removed), Object.keys(before.presets));
  for (const [name, preset] of Object.entries(before.presets)) {
    assert.deepEqual(event.removed[name].roles, Object.fromEntries(FIVE.filter(role => preset.roles[role]).map(role => [role, preset.roles[role]])), name);
    assert.deepEqual(event.removed[name].fallback, Object.fromEntries(FIVE.filter(role => preset.fallback?.[role]).map(role => [role, preset.fallback[role]])), name);
  }
  assert.ok(event.differs.some(item => item.preset === 'B-x' && item.slot === 'watch'));
  assert.equal(event.backup, path.basename(backupFile(home)));
});

test('M8 다시 치기: 이미 나뉜 파일은 "바뀐 것 없음", 프리셋에 다섯 자리 값이 다시 생겼으면 그것만 지운다', () => {
  const home = migrated(), text = fileText(home);
  const again = attempt(home, {revision: REVISION + 1, reason: '다시'});
  assert.match(again.error?.message ?? '', /바뀐 것 없음/);
  assert.equal(fileText(home), text);
  assert.equal(settingsEvents(home).length, 1);
  // 옛 코드가 프리셋에 다섯 자리 값을 다시 적은 파일(쓰이지 않는 값).
  const dirty = fileJson(home);
  dirty.presets.B.roles.watch = c('codex', 'gpt-t-luna', 'low');
  dirty.presets['B-x'].fallback = {...dirty.presets['B-x'].fallback, watch: [c('codex', 'gpt-t-m1', 'max')]};
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(dirty, null, 2));
  const out = run(home, {revision: REVISION + 1, reason: '남은 값 정리'});
  const after = fileJson(home);
  assert.deepEqual([out.revision, after.revision], [REVISION + 2, REVISION + 2]);
  assert.deepEqual(after.machine, dirty.machine, 'machine 값은 건드리지 않는다');
  assert.equal(Object.hasOwn(after.presets.B.roles, 'watch') || Object.hasOwn(after.presets['B-x'].fallback ?? {}, 'watch'), false);
  const event = settingsEvents(home).at(-1);
  assert.deepEqual([event.action, event.scope, event.revision, Object.hasOwn(event, 'preset')], ['migrate', 'machine', REVISION + 2, false]);
  assert.deepEqual(event.removed, {B: {roles: {watch: c('codex', 'gpt-t-luna', 'low')}, fallback: {}}, 'B-x': {roles: {}, fallback: {watch: [c('codex', 'gpt-t-m1', 'max')]}}});
  assert.deepEqual(event.before, event.after);
  assert.match(attempt(home, {revision: REVISION + 2, reason: '또'}).error?.message ?? '', /바뀐 것 없음/);
});

test('M9 파일은 바뀌었는데 원장 기록이 실패한 틈: 다시 실행하면 빠진 사건을 채우고(revision 그대로) 세 번째는 "바뀐 것 없음"이다', () => {
  const failingOnce = home => {
    let failed = false;
    return entry => { if (!failed) { failed = true; throw new Error('원장 쓰기 실패'); } appendLedger({...entry, t: new Date().toISOString()}, home); };
  };
  // 이주
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  const record = failingOnce(home);
  assert.match(attempt(home, WRITE, {record}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fileJson(home).revision, REVISION + 1);
  assert.ok(fileJson(home).machine);
  assert.deepEqual(settingsEvents(home), []);
  const text = fileText(home);
  const second = run(home, {revision: REVISION + 1, reason: '다시 실행', quote: undefined}, {record});
  assert.deepEqual([second.refilled, second.revision], [true, REVISION + 1]);
  assert.equal(fileText(home), text, '파일은 그대로다');
  const events = settingsEvents(home);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].action, events[0].scope, events[0].revision, events[0].refilled, events[0].reason], ['migrate', 'machine', REVISION + 1, true, '다시 실행']);
  // 지운 값은 백업 파일에서 다시 만든다.
  assert.deepEqual(events[0].removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '세 번째'}, {record}).error?.message ?? '', /바뀐 것 없음/);
  assert.equal(settingsEvents(home).length, 1);
  // 되돌리기도 같은 순서다.
  const undoRecord = failingOnce(home);
  assert.match(attempt(home, {undo: true, revision: REVISION + 1, reason: '되돌리기'}, {record: undoRecord}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fileJson(home).machine, undefined);
  assert.equal(fileJson(home).revision, REVISION + 2);
  const undone = fileText(home);
  const refilled = run(home, {undo: true, revision: REVISION + 2, reason: '되돌리기 다시'}, {record: undoRecord});
  assert.deepEqual([refilled.refilled, refilled.revision], [true, REVISION + 2]);
  assert.equal(fileText(home), undone);
  assert.deepEqual(settingsEvents(home).map(event => [event.action, event.revision, event.refilled === true]),
    [['migrate', REVISION + 1, true], ['migrate-undo', REVISION + 2, true]]);
  assert.match(attempt(home, {undo: true, revision: REVISION + 2, reason: '세 번째'}, {record: undoRecord}).error?.message ?? '', /바뀐 것 없음/);
  assert.equal(settingsEvents(home).length, 2);
});

test('M10 --undo: 지금의 machine 값을 모든 프리셋에 다시 적고 machine을 지운다(이주 뒤 고친 값이 실리고, 비운 자리는 프리셋에서도 비운다)', () => {
  const home = migrated();
  // 이주 뒤 기계 공통에서 고친 것: 감시 AI 값, 감시 AI 대체 후보 비움, 비서 비움, 슈퍼감독 대체 후보 추가.
  const flags = revision => ({revision, reason: '기계 공통 수정'});
  const write = (argv, extra) => runnersCommand(argv, {...flags(fileJson(home).revision), ...extra}, {home, by: '사람', record: () => {}});
  write(['set', 'watch'], {runner: 'codex', model: 'gpt-t-luna', effort: 'low'});
  write(['fallback', 'watch'], {set: ''});
  write(['set', 'secretary'], {clear: true});
  write(['fallback', 'super'], {set: 'codex:gpt-t-sol:high'});
  // 프리셋 쪽 변경(작업자)과 즐겨찾기도 이주 뒤에 바뀌었다.
  write(['set', 'worker'], {runner: 'claude', model: 'claude-t-opus', effort: 'medium'});
  const mid = fileJson(home);
  // 떠 있는 감시기·대시보드가 옛 코드여도 되돌리기는 막지 않는다(되돌린 파일은 옛 코드도 읽는다).
  const old = clear({watchProcesses: () => [{pid: 9, startedAt: at(20)}], dashboard: {alive: () => true, read: () => ({runtime: {}})}});
  const out = run(home, {undo: true, revision: mid.revision, reason: '되돌리기'}, {migrate: old});
  const after = fileJson(home);
  assert.deepEqual([out.revision, after.revision, out.undone], [mid.revision + 1, mid.revision + 1, true]);
  assert.equal(Object.hasOwn(after, 'machine'), false);
  for (const [name, preset] of Object.entries(after.presets)) {
    assert.deepEqual(preset.roles.watch, c('codex', 'gpt-t-luna', 'low'), name);
    for (const role of ['super', 'senior', 'explain']) assert.deepEqual(preset.roles[role], mid.machine.roles[role], `${name} ${role}`);
    // 기계 공통에서 비운 자리·빈 목록은 모든 프리셋에서도 비어 있다.
    assert.equal(Object.hasOwn(preset.roles, 'secretary'), false, name);
    assert.equal(Object.hasOwn(preset.fallback ?? {}, 'watch'), false, name);
    assert.equal(Object.hasOwn(preset.fallback ?? {}, 'explain'), false, name);
    assert.deepEqual(preset.fallback.super, [c('codex', 'gpt-t-sol', 'high')], name);
    // 네 자리와 그 대체 후보는 그대로다(이주 뒤 프리셋 변경 포함).
    for (const role of FOUR) {
      assert.deepEqual(preset.roles[role], mid.presets[name].roles[role], `${name} ${role}`);
      assert.deepEqual(preset.fallback?.[role], mid.presets[name].fallback?.[role], `${name} ${role} 대체 후보`);
    }
  }
  assert.deepEqual(after.presets.B.roles.worker, c('claude', 'claude-t-opus', 'medium'));
  for (const key of ['version', 'activePreset', 'runners', 'families', 'blocked', 'favorites', 'compare']) assert.deepEqual(after[key], mid[key], key);
  // 되돌린 뒤의 읽기 결과는 되돌리기 직전(machine 기준)과 같다.
  const event = settingsEvents(home).at(-1);
  assert.deepEqual([event.action, event.scope, event.revision, Object.hasOwn(event, 'preset')], ['migrate-undo', 'machine', mid.revision + 1, false]);
  const five = {roles: mid.machine.roles, fallback: mid.machine.fallback};
  assert.deepEqual(event.before, five);
  assert.deepEqual(event.after, five);
  assert.deepEqual(event.presets, Object.keys(mid.presets));
  // machine 없는 파일(이주한 적 없음·이미 되돌림)의 --undo는 "바뀐 것 없음"이다.
  assert.match(attempt(home, {undo: true, revision: after.revision, reason: '또'}).error?.message ?? '', /바뀐 것 없음/);
  const never = homeWith(opsShaped(), 'kadan-migrate-'), text = fileText(never);
  assert.match(attempt(never, {undo: true, revision: REVISION, reason: '되돌리기'}).error?.message ?? '', /바뀐 것 없음/);
  assert.equal(fileText(never), text);
  assert.deepEqual(settingsEvents(never), []);
});

test('M10 --undo 뒤의 읽기 결과는 되돌리기 직전(기계 공통 기준)과 같고, 다시 이주할 수 있다', () => {
  const home = migrated();
  const readBefore = stripped(collect(home)), revision = fileJson(home).revision;
  run(home, {undo: true, revision, reason: '되돌리기'});
  assert.deepEqual(stripped(collect(home)), readBefore);
  const again = run(home, {revision: revision + 1, reason: '다시 이주'});
  assert.equal(again.revision, revision + 2);
  assert.deepEqual(stripped(collect(home)), readBefore);
  assert.deepEqual(settingsEvents(home).map(event => event.action), ['migrate', 'migrate-undo', 'migrate']);
});

test('M12 이주 전 --preset으로 뜬 슈퍼감독: 실제로 이주한 파일에서 restart --model-from-settings가 기계 공통 값으로 성공한다', () => {
  const ID = '0197aaaa-1111-4222-8333-444455556666';
  const OLD = 'claude --model claude-t-haiku --effort low --dangerously-skip-permissions';
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-migrate-u-')), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-migrate-cwd-'));
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.mkdirSync(path.join(homeDir, '.claude/projects/-x'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, '.claude/sessions/150.json'), JSON.stringify({sessionId: ID, tmux: 'kadan-s:@3.%3'}));
  fs.writeFileSync(path.join(homeDir, `.claude/projects/-x/${ID}.jsonl`), '{}');
  const restart = home => {
    // 이주 전에 --preset 비교-a로 띄운 슈퍼감독(시작 기록에 프리셋 출처 칸).
    const entries = [{kind: 'start', floor: 'tmux', role: 's', session: 'kadan-s', cmd: OLD, cwd, panePid: '100', roleProfile: 'super', by: 'boss',
      t: '2026-11-26T00:00:00Z', presetSource: 'preset', settingsPreset: '비교-a'}];
    let pid = '100';
    const floor = {name: 'tmux', alive: () => true, pid: () => pid, stop: () => {}, create: () => { pid = '200'; return {panePid: '200'}; }};
    const deps = {read: () => entries, record: entry => entries.push({t: new Date().toISOString(), ...entry}), pendingCards: () => [], closeWindow: () => ({}),
      openWindow: () => ({method: 'manual'}), paneInfo: () => ({panePid: '100', location: 'kadan-s:@3.%3'}),
      processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: OLD}], openFiles: () => [], processStartedAt: () => 1000,
      readJson: file => JSON.parse(fs.readFileSync(file, 'utf8')), homeDir, beforeStop: () => {}};
    const receipt = restartRole({home, role: 's', session: 'kadan-s', flags: {'model-from-settings': true}, floor, settings: readSettings(home), deps});
    return {receipt, start: entries.at(-1)};
  };
  // 이주 전: 그 프리셋(비교-a)의 슈퍼감독 값(강도 high)으로 다시 뜬다(지금 동작).
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  const beforeMigrate = restart(home);
  assert.deepEqual([beforeMigrate.receipt.model, beforeMigrate.receipt.modelFromSettings.effort, beforeMigrate.start.settingsPreset],
    ['claude-t-opus', 'high', '비교-a']);
  // 실제로 이주한 파일: 프리셋 비교-a에는 이제 슈퍼감독 값이 없다. 기계 공통 값(활성 B의 슈퍼감독, 강도 medium)으로 성공한다.
  run(home, WRITE);
  assert.equal(Object.hasOwn(fileJson(home).presets['비교-a'].roles, 'super'), false);
  const {receipt, start} = restart(home);
  const machineSuper = fileJson(home).machine.roles.super;
  assert.deepEqual([receipt.model, receipt.modelFromSettings.effort, receipt.modelFromSettings.scope, receipt.modelFromSettings.preset],
    [machineSuper.model, 'medium', 'machine', null]);
  assert.deepEqual([start.settingsPreset, start.settingsScope, start.settingsRevision], [null, 'machine', REVISION + 1]);
  assert.equal('presetSource' in start, false);
  assert.match(start.cmd, new RegExp(`--model ${machineSuper.model} --effort ${machineSuper.effort}`));
});

test('M1 실제 CLI: migrate --dry-run은 온전한 JSON 한 벌을 내고 격리 홈을 건드리지 않는다(운영 세션·포트에 닿지 않게 격리 소켓·빈 포트)', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  // 아무도 듣지 않는 포트를 격리 홈 설정에 적는다(대시보드 세션이 없으면 읽지도 않는다).
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({port: 1}));
  const before = {files: listing(home), text: fileText(home)};
  const result = spawnSync(process.execPath, [CLI, 'runners', 'migrate', '--dry-run'], {encoding: 'utf8', timeout: 30000,
    env: {...process.env, KADAN_HOME: home, KADAN_ROLE: '', KADAN_SOCKET: `kadan-migrate-test-${process.pid}`, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', TMUX: '', TMUX_PANE: ''}});
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual([out.dryRun, out.plan.from.preset, Object.keys(out.checks)], [true, 'B', ['who', 'compare', 'watch', 'dashboard']]);
  assert.deepEqual([out.checks.watch.ok, out.checks.dashboard.ok], [true, true], '격리 홈에는 감시기도 대시보드 세션도 없다');
  assert.deepEqual({files: listing(home).filter(name => !name.startsWith('kadan.sqlite')), text: fileText(home)},
    {files: before.files.filter(name => !name.startsWith('kadan.sqlite')), text: before.text});
});
