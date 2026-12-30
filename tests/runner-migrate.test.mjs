// 프리셋 분리 PR 4 "이주 명령": kadan runners migrate가 운영 꼴 설정 파일(machine 칸 없음)을 기계 공통 자리로 나누고,
// --undo가 지금 기계 공통 값을 프리셋에 다시 적는다. 기대값 표 M1~M12(시험 이름의 행 번호. M11 새 설치는 runner-settings.test.mjs,
// M5의 Autopilot 가드 쪽은 runners-quote.test.mjs).
// 운영에 닿지 않게: 설정·원장은 격리 홈, 감시기 프로세스 목록과 대시보드 응답은 주입한 가짜다. 주입을 빠뜨린 호출은 기본 의존을
// 타지 않고 던진다(시험 홈에는 floor가 없다). 실물 CLI 시험은 격리 tmux 소켓과 아무도 듣지 않는 포트를 쓴다.
import './helpers/isolated-home.mjs';
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {configPath, dashboardRequestPort} from '../src/quickstart.mjs';
import {initSettings, readSettings} from '../src/runner-settings.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {buildCycleEntry} from '../src/watch-cycle.mjs';
import {restartRole} from '../src/restart.mjs';
import {c, collect, homeWith as plainHome, opsShaped} from './helpers/runner-slots-fixture.mjs';

// 이주를 부르는 시험 홈에는 예외 없이 닫힌 포트를 적는다. 대시보드 확인은 카단 세션이 없어도 홈 설정의 포트를 읽으므로(N1),
// 포트를 적지 않은 홈은 기본 포트(운영 대시보드가 쓰는 포트)로 간다. 설정 파일 이름은 코드에서 가져오고(quickstart.json),
// 적은 뒤에는 이주 명령이 읽을 포트가 정말 그 포트인지 확인한다(2026-12-04: 파일 이름을 잘못 알고 적어 운영 포트로 요청이 갔다).
// 닫힌 포트: 관리자 권한 없이는 열 수 없는 낮은 번호이고 fetch가 스스로 막는 포트 목록(1·7·9 …)에 들지 않는다 — 실제로 연결을
// 시도해 연결 거부를 받는다.
const CLOSED_PORT = 4, OPS_PORT = 8790;
const PORTS = new Set();
const setPort = (home, port) => {
  assert.notEqual(Number(port), OPS_PORT, '운영 대시보드 포트는 시험에서 쓰지 않는다');
  fs.writeFileSync(configPath(home), JSON.stringify({port}));
  const resolved = dashboardRequestPort({home});
  assert.equal(resolved, String(port), '이주 명령이 읽을 대시보드 포트가 시험이 적은 포트다');
  assert.notEqual(resolved, String(OPS_PORT), '이주 명령이 읽을 대시보드 포트가 운영 포트가 아니다');
  PORTS.add(Number(port));
};
after(() => console.log(`대시보드 포트 기록(시험 홈에 적은 포트 전부, 이주 명령은 이 포트만 읽는다): ${[...PORTS].join(', ')} — ${OPS_PORT} 없음`));
const homeWith = (settings, prefix) => {
  const home = plainHome(settings, prefix);
  setPort(home, CLOSED_PORT);
  return home;
};

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'], FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];
const REVISION = 121, SUPER = 'x-슈퍼감독', QUOTE = '기계 공통 자리로 나눠 줘';
const NOW = Date.now(), at = minutesAgo => new Date(NOW - minutesAgo * 60_000).toISOString();
const fileText = home => fs.readFileSync(path.join(home, 'runner-settings.json'), 'utf8');
const fileJson = home => JSON.parse(fileText(home));
const settingsEvents = home => readLedger(home).filter(entry => entry.kind === 'runner-settings');
const listing = home => fs.readdirSync(home).sort();
const backupFile = (home, revision = REVISION) => path.join(home, `runner-settings.before-machine.r${revision}.json`);

// 조건이 모두 통과하는 가짜 바깥 상태: 감시기 없음, 대시보드 꺼짐(세션이 없고 설정 포트는 연결 거부).
const refused = () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), {code: 'ECONNREFUSED'}); };
const clear = (over = {}) => ({now: NOW, watchProcesses: () => [], ...over,
  dashboard: {alive: () => false, read: refused, ...over.dashboard}});
// role은 호출 프로세스의 KADAN_ROLE(카단 세션 안에서 치는가)이다. 사람은 null. 시험은 늘 밝혀 넣는다(시험을 돌리는 세션의 값을 타지 않게).
function run(home, flags, {by = '사람', role = by === '사람' ? null : by, migrate = clear(), record} = {}) {
  return runnersCommand(['migrate'], flags, {home, by, kadanRole: role, migrate,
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
  assert.ok(RUNNER_SLOTS_LEVEL >= MIGRATE_DASHBOARD_LEVEL, '지금 코드의 단계가 이주 조건 이상이다(지금 코드로 띄운 대시보드는 이주를 통과한다)');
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
  // (나) 단계 미달·칸 없음·숫자 단계가 아닌 값 → 거절. 단계 2(3b 이전 코드) 대시보드는 거절되는 것이 맞다.
  for (const runtime of [{runnerSlots: 2}, {runnerSlots: 1}, {}, {runnerSlots: '3'}, {runnerSlots: true}, null]) {
    const low = check(() => ({runtime}));
    assert.equal(low.dry.ok, false, JSON.stringify(runtime));
    assert.match(low.dry.reason, /대시보드.*단계/);
    assert.match(low.write.error?.message ?? '', /대시보드.*단계/);
    assert.equal(fileJson(low.home).machine, undefined);
  }
  // (다) 연결 실패·응답 해석 실패 → 거절(세션이 살아 있는데 연결이 거부돼도 거절이다)
  for (const failure of [() => { throw new Error('connect ECONNREFUSED 127.0.0.1'); }, refused, () => { throw new SyntaxError('Unexpected token'); }, () => 'not-json', () => null]) {
    const broken = check(failure);
    assert.equal(broken.dry.ok, false);
    assert.match(broken.dry.reason, /대시보드.*읽지 못/);
    assert.match(broken.write.error?.message ?? '', /대시보드.*읽지 못/);
  }
  // (라) 대시보드 프로세스 없음(세션이 없고 설정 포트는 연결 거부) → 통과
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
  // 아무도 듣지 않는 포트가 격리 홈 설정에 적혀 있다(homeWith). 세션이 없어도 그 포트를 읽고, 연결 거부라 꺼진 것으로 본다.
  assert.equal(dashboardRequestPort({home}), String(CLOSED_PORT));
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
// ── PR 4 1라운드 수정(기대값 표 N1~N7)
// 남은 기록 파일: 설정 파일은 바꿨는데 아직 원장에 적지 못한 이주 계열 사건(원장 기록이 성공하면 치운다).
const pendingFile = home => path.join(home, 'runner-settings.migrate-pending.json');
const writeSettings = (home, value) => fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(value, null, 2) + '\n');
const ledgerRecord = home => entry => appendLedger({...entry, t: new Date().toISOString()}, home);
// 첫 기록만 실패하는 기록 함수(설정 파일 교체는 성공하고 원장 기록만 실패한 틈).
const failOnce = home => {
  let failed = false;
  return entry => { if (!failed) { failed = true; throw new Error('원장 쓰기 실패'); } ledgerRecord(home)(entry); };
};
const failAlways = () => { throw new Error('원장 쓰기 실패'); };
const eventLine = event => [event.action, event.revision, event.refilled === true, event.cleanup === true];
const LEFT_WATCH = c('codex', 'gpt-t-luna', 'low'), LEFT_LIST = [c('codex', 'gpt-t-m1', 'max')];
// 옛 코드가 프리셋에 다섯 자리 값을 다시 적은 파일로 만든다(revision은 그대로).
const addLeftovers = home => {
  const value = fileJson(home);
  value.presets.B.roles.watch = LEFT_WATCH;
  value.presets['B-x'].fallback = {...value.presets['B-x'].fallback, watch: LEFT_LIST};
  writeSettings(home, value);
};
const LEFT_REMOVED = {B: {roles: {watch: LEFT_WATCH}, fallback: {}}, 'B-x': {roles: {}, fallback: {watch: LEFT_LIST}}};

// 가짜 대시보드(다른 프로세스, 127.0.0.1의 임시 포트). mode: 숫자면 그 단계를 답하고, garbage·http500·hang은 이름대로다.
async function fakeDashboard(mode) {
  const server = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const mode = process.argv[1];
    const s = http.createServer((req, res) => {
      if (mode === 'hang') return;
      if (mode === 'http500') { res.writeHead(500); return res.end('no'); }
      res.writeHead(200, {'content-type': 'application/json'});
      if (mode === 'garbage') return res.end('<html>');
      res.end(JSON.stringify({runtime: {commit: 'd'.repeat(40), runnerSlots: Number(mode)}, path: req.url}));
    });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
  `, String(mode)], {stdio: ['ignore', 'pipe', 'inherit']});
  const port = await new Promise((resolve, reject) => {
    server.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
    server.once('error', reject);
  });
  return {port, async stop() {
    server.kill('SIGKILL');
    if (server.exitCode === null && server.signalCode === null) await new Promise(resolve => server.once('exit', resolve));
    const listeners = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {encoding: 'utf8'});
    assert.equal(listeners.stdout.trim(), '');
    console.log(`검증 서버 종료: PID ${server.pid}, 127.0.0.1:${port}, lsof LISTEN 없음`);
  }};
}

test('N1 대시보드 확인은 카단 세션 유무와 무관하게 설정 포트의 요약 응답을 한 번 읽는다: 연결 거부만 "꺼짐"이고, 단독으로 뜬 옛 대시보드는 거절한다', async () => {
  const {readDashboardSummary} = await import('../src/runner-migrate.mjs');
  // 읽기는 가짜를 넣지 않는다: 기본 길(격리 홈 설정의 포트로 127.0.0.1에 실제 GET)을 탄다. 세션 유무만 넣는다.
  const at = (port, session = false) => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    setPort(home, port);
    const migrate = {now: NOW, watchProcesses: () => [], dashboard: {alive: () => session}};
    return {home, dry: run(home, {'dry-run': true}, {migrate}).checks.dashboard, write: attempt(home, WRITE, {migrate})};
  };
  const servers = [];
  const up = async mode => { const server = await fakeDashboard(mode); servers.push(server); return server; };
  try {
    // (가) 세션은 없는데 설정 포트에 단계 2(3b 이전 코드) 대시보드가 떠 있다(카단 세션 밖에서 단독으로 띄운 옛 대시보드) → 거절.
    for (const session of [false, true]) {
      const low = at((await up(2)).port, session);
      assert.equal(low.dry.ok, false, `세션 ${session}`);
      assert.match(low.dry.reason, /대시보드.*단계/);
      assert.match(low.write.error?.message ?? '', /대시보드.*단계/);
      assert.equal(fileJson(low.home).machine, undefined);
      assert.equal(fileJson(low.home).revision, REVISION);
    }
    // (나) 단계 3 → 통과(세션이 없어도 응답이 오면 단계를 본다).
    const three = await up(3);
    for (const session of [false, true]) {
      const pass = at(three.port, session);
      assert.equal(pass.dry.ok, true, pass.dry.reason);
      assert.equal(pass.write.error, undefined);
      assert.equal(fileJson(pass.home).revision, REVISION + 1);
    }
    // (라) 해석 실패·HTTP 오류·시간 초과 → 세션이 없어도 거절("꺼짐"으로 보지 않는다).
    for (const mode of ['garbage', 'http500']) {
      const broken = at((await up(mode)).port);
      assert.equal(broken.dry.ok, false, mode);
      assert.match(broken.dry.reason, /대시보드.*읽지 못/, mode);
      assert.match(broken.write.error?.message ?? '', /대시보드.*읽지 못/, mode);
      assert.equal(fileJson(broken.home).machine, undefined, mode);
    }
    const hang = await up('hang');
    const slow = (() => { try { readDashboardSummary(hang.port, {timeoutMs: 300}); return null; } catch (error) { return error; } })();
    assert.match(slow?.message ?? '', /대시보드 요약 응답/);
    assert.notEqual(slow.code, 'ECONNREFUSED');
    const hangHome = homeWith(opsShaped(), 'kadan-migrate-');
    const hangDeps = {now: NOW, watchProcesses: () => [], dashboard: {alive: () => false, read: () => readDashboardSummary(hang.port, {timeoutMs: 300})}};
    assert.match(attempt(hangHome, WRITE, {migrate: hangDeps}).error?.message ?? '', /대시보드.*읽지 못/);
    assert.equal(fileJson(hangHome).machine, undefined);
    // (다) 연결 거부(그 포트에 듣는 것이 없다): 세션이 없으면 "꺼짐"으로 통과, 세션이 살아 있으면 지금처럼 거절.
    await three.stop();
    const refusedError = (() => { try { readDashboardSummary(three.port); return null; } catch (error) { return error; } })();
    assert.equal(refusedError?.code, 'ECONNREFUSED');
    const off = at(three.port);
    assert.equal(off.dry.ok, true, off.dry.reason);
    assert.match(off.dry.reason, /꺼짐/);
    assert.equal(off.write.error, undefined);
    assert.equal(fileJson(off.home).revision, REVISION + 1);
    const lost = at(three.port, true);
    assert.equal(lost.dry.ok, false);
    assert.match(lost.write.error?.message ?? '', /대시보드.*읽지 못/);
    assert.equal(fileJson(lost.home).machine, undefined);
  } finally { for (const server of servers) await server.stop(); }
});

test('N2 (가) 새 설치(machine 있음) 뒤 --undo의 원장 기록 실패: 다시 실행하면 빠진 migrate-undo 사건을 채우고 세 번째는 "바뀐 것 없음"이다', async () => {
  const {initSettings} = await import('../src/runner-settings.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-migrate-init-'));
  setPort(home, CLOSED_PORT);
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners: [{id: 'codex', spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"'}]}));
  initSettings(home, {by: '사람', reason: '새 설치', record: ledgerRecord(home)});
  assert.ok(fileJson(home).machine, '새 설치는 machine 칸을 만든다');
  const record = failOnce(home);
  assert.match(attempt(home, {undo: true, revision: 1, reason: '되돌리기'}, {record}).error?.message ?? '', /원장 쓰기 실패/);
  assert.deepEqual([fileJson(home).revision, Object.hasOwn(fileJson(home), 'machine')], [2, false]);
  assert.deepEqual(settingsEvents(home).map(event => event.action), ['init']);
  const text = fileText(home);
  const second = run(home, {undo: true, revision: 2, reason: '되돌리기 다시'}, {record});
  assert.deepEqual([second.refilled, second.revision], [true, 2]);
  assert.equal(fileText(home), text, '파일은 그대로다');
  const events = settingsEvents(home);
  assert.deepEqual(events.map(event => [event.action, event.revision, event.refilled === true]), [['init', 1, false], ['migrate-undo', 2, true]]);
  assert.deepEqual([events[1].scope, events[1].reason, Object.hasOwn(events[1], 'preset')], ['machine', '되돌리기 다시', false]);
  assert.match(attempt(home, {undo: true, revision: 2, reason: '세 번째'}, {record}).error?.message ?? '', /바뀐 것 없음/);
  assert.equal(settingsEvents(home).length, 2);
  assert.equal(fs.existsSync(pendingFile(home)), false, '채운 뒤에는 남은 기록 파일이 없다');
});

test('N2 (나) 이주 뒤 옛 키 정리의 원장 기록 실패: 다시 실행하면 지운 값이 실린 정리 사건을 채우고 세 번째는 "바뀐 것 없음"이다', () => {
  const home = migrated();
  addLeftovers(home);
  const record = failOnce(home);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '남은 값 정리'}, {record}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fileJson(home).revision, REVISION + 2);
  assert.deepEqual(settingsEvents(home).map(eventLine), [['migrate', REVISION + 1, false, false]]);
  const text = fileText(home);
  const second = run(home, {revision: REVISION + 2, reason: '정리 다시'}, {record});
  assert.deepEqual([second.refilled, second.revision], [true, REVISION + 2]);
  assert.equal(fileText(home), text, '파일은 그대로다');
  const events = settingsEvents(home);
  assert.deepEqual(events.map(eventLine), [['migrate', REVISION + 1, false, false], ['migrate', REVISION + 2, true, true]]);
  assert.deepEqual(events[1].removed, LEFT_REMOVED, '정리로 지운 값이 채운 사건에 실린다');
  assert.equal(events[1].reason, '정리 다시');
  assert.match(attempt(home, {revision: REVISION + 2, reason: '세 번째'}, {record}).error?.message ?? '', /바뀐 것 없음/);
  assert.equal(settingsEvents(home).length, 2);
});

test('N2 (다) 이주 기록 실패 뒤 프리셋에 다섯 자리 값이 다시 생긴 파일: 빠진 이주 사건을 먼저 채우고 그다음 정리한다(원래 이주의 출처·달랐던 값·백업 정보 보존)', () => {
  const gap = () => {
    const home = homeWith(opsShaped(), 'kadan-migrate-'), record = failOnce(home);
    assert.match(attempt(home, WRITE, {record}).error?.message ?? '', /원장 쓰기 실패/);
    assert.deepEqual(settingsEvents(home), []);
    addLeftovers(home);
    return {home, record};
  };
  const original = (home, event) => {
    assert.deepEqual(eventLine(event), ['migrate', REVISION + 1, true, false]);
    assert.deepEqual([event.scope, event.from, event.backup], ['machine', {preset: 'B', revision: REVISION}, path.basename(backupFile(home))]);
    assert.deepEqual(event.removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch);
    assert.deepEqual(Object.keys(event.removed), Object.keys(opsShaped().presets));
    assert.ok(event.differs.some(item => item.preset === 'B-x' && item.slot === 'watch'));
    assert.deepEqual(event.before, event.after);
  };
  // 지금 revision으로 다시 치면 한 번에: 빠진 이주 사건을 채우고 남은 값을 정리한다.
  const a = gap();
  const out = run(a.home, {revision: REVISION + 1, reason: '다시'}, {record: a.record});
  assert.deepEqual([out.migrated, out.refilled, out.revision, fileJson(a.home).revision], [true, true, REVISION + 2, REVISION + 2]);
  const events = settingsEvents(a.home);
  assert.deepEqual(events.map(eventLine), [['migrate', REVISION + 1, true, false], ['migrate', REVISION + 2, false, true]]);
  original(a.home, events[0]);
  assert.deepEqual(events[1].removed, LEFT_REMOVED);
  assert.match(attempt(a.home, {revision: REVISION + 2, reason: '세 번째'}, {record: a.record}).error?.message ?? '', /바뀐 것 없음/);
  // 실패한 명령을 그대로(옛 revision) 다시 치면 채우기만 되고 정리는 남는다. 오류로 끝나지 않고 다음에 칠 것을 알린다.
  const b = gap();
  const stale = run(b.home, {...WRITE, reason: '그대로 다시'}, {record: b.record});
  assert.deepEqual([stale.refilled, stale.revision, stale.migrated], [true, REVISION + 1, undefined]);
  assert.match(stale.next, new RegExp(`--revision ${REVISION + 1}`));
  assert.equal(settingsEvents(b.home).length, 1);
  original(b.home, settingsEvents(b.home)[0]);
  assert.deepEqual(fileJson(b.home).presets.B.roles.watch, LEFT_WATCH, '정리는 아직이다');
  const cleaned = run(b.home, {revision: REVISION + 1, reason: '정리'}, {record: b.record});
  assert.deepEqual([cleaned.migrated, cleaned.revision], [true, REVISION + 2]);
  assert.deepEqual(settingsEvents(b.home).map(eventLine), [['migrate', REVISION + 1, true, false], ['migrate', REVISION + 2, false, true]]);
});

test('N2 (라) 같은 누락을 두 호출이 함께 복구해도 복구 사건은 1건이다: 복구가 필요한지는 잠금 안에서 원장을 다시 읽어 정한다', () => {
  // 남은 기록 파일이 없는 틈(파일에는 machine·migratedFrom, 원장에는 이주 사건 없음): 원장을 보고 추정하는 길.
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  assert.match(attempt(home, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  fs.renameSync(pendingFile(home), `${pendingFile(home)}.moved`);
  started(home, SUPER, 'super');
  const stale = readLedger(home);
  assert.equal(stale.filter(entry => entry.kind === 'runner-settings').length, 0);
  // 둘째 호출(슈퍼감독 세션)은 잠금 전에 원장을 읽었고(옛 모습), 잠금을 잡기 전에 첫째 호출의 복구가 끝난다.
  let reads = 0, firstDone = false;
  const migrate = clear({entries: () => reads++ === 0 ? stale : readLedger(home), dashboard: {alive: () => false, read: () => {
    if (!firstDone) { firstDone = true; assert.equal(run(home, {revision: REVISION + 1, reason: '첫째 호출'}).refilled, true); }
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), {code: 'ECONNREFUSED'});
  }}});
  const second = attempt(home, {revision: REVISION + 1, reason: '둘째 호출', quote: QUOTE}, {by: SUPER, migrate});
  assert.match(second.error?.message ?? '', /바뀐 것 없음/);
  assert.ok(reads >= 2, '잠금 안에서 원장을 다시 읽는다');
  const events = settingsEvents(home);
  assert.deepEqual(events.map(event => [event.action, event.revision, event.refilled === true, event.reason]), [['migrate', REVISION + 1, true, '첫째 호출']]);
});

test('N3 이미 있는 백업 파일: 원본과 같은 바이트·권한 600일 때만 그대로 쓰고, 내용이 다르거나 비었거나 권한이 다르면 저장 전에 거절한다', () => {
  const settingsFile = home => path.join(home, 'runner-settings.json');
  // (가) 같은 바이트·600 → 그대로 쓴다.
  const same = homeWith(opsShaped(), 'kadan-migrate-'), bytes = fs.readFileSync(settingsFile(same));
  fs.writeFileSync(backupFile(same), bytes, {mode: 0o600});
  assert.equal(run(same, WRITE).revision, REVISION + 1);
  assert.deepEqual(fs.readFileSync(backupFile(same)), bytes);
  // (나) 내용이 다름·빈 파일, (다) 권한이 600이 아님 → 거절. 설정·원장·그 백업 파일 모두 그대로다.
  const cases = [
    ['빈 파일', home => fs.writeFileSync(backupFile(home), '', {mode: 0o600})],
    ['다른 내용', home => fs.writeFileSync(backupFile(home), JSON.stringify({...opsShaped(), activePreset: 'B-x'}), {mode: 0o600})],
    ['권한 644', home => { fs.writeFileSync(backupFile(home), fs.readFileSync(settingsFile(home)), {mode: 0o600}); fs.chmodSync(backupFile(home), 0o644); }],
  ];
  for (const [name, prepare] of cases) {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    prepare(home);
    const before = {text: fileText(home), backup: fs.readFileSync(backupFile(home)), mode: fs.statSync(backupFile(home)).mode & 0o777};
    const error = attempt(home, WRITE).error;
    assert.match(error?.message ?? '', /백업 파일/, name);
    assert.ok(error.message.includes(path.basename(backupFile(home))), `${name}: 어느 파일인지 알린다`);
    assert.equal(fileText(home), before.text, name);
    assert.deepEqual(fs.readFileSync(backupFile(home)), before.backup, `${name}: 덮어쓰지 않는다`);
    assert.equal(fs.statSync(backupFile(home)).mode & 0o777, before.mode, name);
    assert.deepEqual(settingsEvents(home), [], name);
    assert.equal(fs.existsSync(pendingFile(home)), false, name);
  }
});

test('N3 빠진 이주 사건을 원장만 보고 채울 때는 검증된 백업에서 지운 값을 읽는다: 백업이 없거나 검증에 실패하면 채우지 않고 거절한다', () => {
  // 남은 기록 파일이 없는 틈을 만든다(파일에는 machine·migratedFrom, 원장에는 이주 사건 없음).
  const gap = () => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    assert.match(attempt(home, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
    fs.renameSync(pendingFile(home), `${pendingFile(home)}.moved`);
    return home;
  };
  const again = {revision: REVISION + 1, reason: '다시'};
  // 검증된 백업(600·해석됨·revision과 활성 프리셋이 출처와 같음·machine 없음) → 채운다.
  const valid = gap();
  assert.equal(run(valid, again).refilled, true);
  const [event] = settingsEvents(valid);
  assert.deepEqual(eventLine(event), ['migrate', REVISION + 1, true, false]);
  assert.deepEqual(event.removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch);
  assert.deepEqual(event.from, {preset: 'B', revision: REVISION});
  // 백업이 없거나 검증 실패 → 거절. 지운 값 없이 채우지 않는다.
  const broken = [
    ['없음', home => fs.renameSync(backupFile(home), `${backupFile(home)}.moved`)],
    ['빈 파일', home => fs.writeFileSync(backupFile(home), '')],
    ['다른 revision', home => fs.writeFileSync(backupFile(home), JSON.stringify({...opsShaped(), revision: REVISION - 1}))],
    ['다른 활성 프리셋', home => fs.writeFileSync(backupFile(home), JSON.stringify({...opsShaped(), activePreset: 'B-x'}))],
    ['machine이 든 파일', home => fs.writeFileSync(backupFile(home), fileText(home))],
    ['권한 644', home => fs.chmodSync(backupFile(home), 0o644)],
  ];
  for (const [name, damage] of broken) {
    const home = gap();
    damage(home);
    const text = fileText(home);
    const error = attempt(home, again).error;
    assert.match(error?.message ?? '', /백업 파일/, name);
    assert.doesNotMatch(error.message, /바뀐 것 없음/, name);
    assert.deepEqual(settingsEvents(home), [], `${name}: 채우지 않는다`);
    assert.equal(fileText(home), text, name);
  }
});

test('N4 사람인지 역할 세션인지는 호출 프로세스의 KADAN_ROLE 유무로 정한다(원장 행위자 이름으로 정하지 않는다)', () => {
  // 사람 이름 목록과 이름이 겹치는 역할 세션: 원문이 없으면 거절, 원문이 있어도 슈퍼감독이 아니면 거절.
  const named = (prepare, flags) => {
    const home = homeWith(opsShaped(), 'kadan-migrate-');
    prepare?.(home);
    return {home, ...attempt(home, flags, {by: '사람', role: '사람'}), dry: run(home, {'dry-run': true}, {by: '사람', role: '사람'}).checks.who};
  };
  const bare = named(home => started(home, '사람', 'super'), WRITE);
  assert.match(bare.error?.message ?? '', /--quote "<kyle 원문>"/);
  assert.equal(fileJson(bare.home).machine, undefined);
  const worker = named(home => started(home, '사람', 'worker'), {...WRITE, quote: QUOTE});
  assert.match(worker.error?.message ?? '', /슈퍼감독.*만/);
  assert.equal(worker.dry.ok, false);
  assert.equal(fileJson(worker.home).machine, undefined);
  const unknown = named(null, {...WRITE, quote: QUOTE});
  assert.match(unknown.error?.message ?? '', /시작 기록.*없/);
  // 이름이 겹쳐도 슈퍼감독 세션 + 원문이면 통과하고, 원문이 사건에 남는다.
  const ok = named(home => started(home, '사람', 'super'), {...WRITE, quote: QUOTE});
  assert.equal(ok.error, undefined);
  const [event] = settingsEvents(ok.home);
  assert.deepEqual([event.action, event.by, event.quote, event.viaChat], ['migrate', '사람', QUOTE, true]);
  // 세션 밖(KADAN_ROLE 없음)에서 치면 원장 행위자 이름이 무엇이든 사람이다.
  const outside = homeWith(opsShaped(), 'kadan-migrate-');
  assert.equal(run(outside, WRITE, {by: SUPER, role: null}).revision, REVISION + 1);
  assert.equal(run(homeWith(opsShaped(), 'kadan-migrate-'), {'dry-run': true}, {by: SUPER, role: null}).checks.who.ok, true);
});

// 실제 CLI: 격리 홈·격리 tmux 소켓·닫힌 포트. 운영 홈·운영 세션·운영 포트에 닿지 않는다.
const cli = (home, args, env = {}) => spawnSync(process.execPath, [CLI, 'runners', 'migrate', ...args], {encoding: 'utf8', timeout: 30000,
  env: {...process.env, KADAN_HOME: home, KADAN_ROLE: '', KADAN_SOCKET: `kadan-migrate-test-${process.pid}`, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', TMUX: '', TMUX_PANE: '', ...env}});

test('N4 실제 CLI: KADAN_ROLE이 있는 세션은 이름이 사람 이름과 겹쳐도 원문 없이 치지 못하고, KADAN_ROLE이 없으면 --reason만으로 이주한다', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-'), text = fileText(home);
  const refused = cli(home, ['--revision', String(REVISION), '--reason', '이주'], {KADAN_ROLE: '사람'});
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--quote "<kyle 원문>"/);
  assert.equal(fileText(home), text);
  const person = cli(home, ['--revision', String(REVISION), '--reason', '이주']);
  assert.equal(person.status, 0, person.stderr);
  assert.deepEqual([JSON.parse(person.stdout).migrated, fileJson(home).revision, typeof fileJson(home).machine], [true, REVISION + 1, 'object']);
});

test('N5 위치 인자는 받지 않는다: migrate undo·--dry-run false는 아무것도 바꾸지 않고 거절한다(되돌리기는 --undo로만)', () => {
  const context = home => ({home, by: '사람', kadanRole: null, migrate: clear(), record: ledgerRecord(home)});
  for (const [argv, flags] of [[['migrate', 'undo'], WRITE], [['migrate', 'false'], {'dry-run': true}], [['migrate', '--undo'], WRITE], [['migrate', 'B', 'x'], WRITE]]) {
    const home = homeWith(opsShaped(), 'kadan-migrate-'), text = fileText(home);
    assert.throws(() => runnersCommand(argv, flags, context(home)), /위치 인자.*--undo/, argv.join(' '));
    assert.equal(fileText(home), text, argv.join(' '));
    assert.deepEqual(settingsEvents(home), [], argv.join(' '));
  }
  // 이미 나뉜 파일에서 undo를 위치 인자로 쳐도 되돌리지 않는다.
  const done = migrated(), doneText = fileText(done);
  assert.throws(() => runnersCommand(['migrate', 'undo'], {revision: REVISION + 1, reason: '되돌리기'}, context(done)), /위치 인자/);
  assert.equal(fileText(done), doneText);
  // 실제 CLI로도 같다.
  const home = homeWith(opsShaped(), 'kadan-migrate-'), text = fileText(home);
  for (const args of [['undo', '--revision', String(REVISION), '--reason', '오타'], ['--dry-run', 'false'], ['--dry-run', 'false', '--revision', String(REVISION), '--reason', '오타']]) {
    const result = cli(home, args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, /위치 인자/, args.join(' '));
    assert.equal(fileText(home), text, args.join(' '));
  }
  assert.deepEqual(settingsEvents(home), []);
});

test('N6 --undo: 프리셋에 비서 값·대체 후보가 남아 있고 기계 공통의 그 자리가 빈 파일이면 모든 프리셋에서 그 자리를 비운다', () => {
  const home = migrated();
  const value = fileJson(home);
  // 기계 공통의 비서와 감시 AI 대체 후보는 비어 있는데, 프리셋에는 옛 값이 남아 있다(옛 코드가 다시 적은 값).
  delete value.machine.roles.secretary;
  value.machine.fallback = {};
  for (const name of ['B', 'B-x', '비교-a']) {
    value.presets[name].roles.secretary = c('codex', 'gpt-t-astra', 'high');
    value.presets[name].fallback = {...value.presets[name].fallback, watch: LEFT_LIST, explain: [c('agy', 'gem-t-high')]};
  }
  writeSettings(home, value);
  run(home, {undo: true, revision: value.revision, reason: '되돌리기'});
  const after = fileJson(home);
  assert.equal(Object.hasOwn(after, 'machine'), false);
  for (const [name, preset] of Object.entries(after.presets)) {
    assert.equal(Object.hasOwn(preset.roles, 'secretary'), false, `${name}: 비서 자리 없음`);
    assert.equal(Object.hasOwn(preset.fallback ?? {}, 'watch'), false, `${name}: 감시 AI 대체 후보 없음`);
    assert.equal(Object.hasOwn(preset.fallback ?? {}, 'explain'), false, `${name}: 설명 AI 대체 후보 없음`);
    assert.deepEqual(preset.roles.watch, value.machine.roles.watch, name);
  }
});

test('N6 M9를 슈퍼감독 역할 세션으로: 원문 없이 다시 치면 거절하고, 원문과 함께 다시 치면 채운 사건에 원문·이유가 남는다', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  started(home, SUPER, 'super');
  const record = failOnce(home);
  assert.match(attempt(home, {...WRITE, quote: QUOTE}, {by: SUPER, record}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fileJson(home).revision, REVISION + 1);
  assert.deepEqual(settingsEvents(home), []);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '다시 실행'}, {by: SUPER, record}).error?.message ?? '', /--quote "<kyle 원문>"/);
  assert.deepEqual(settingsEvents(home), [], '원문 없이 채우지 않는다');
  const second = run(home, {revision: REVISION + 1, reason: '다시 실행', quote: '다시 나눠 줘'}, {by: SUPER, record});
  assert.deepEqual([second.refilled, second.revision], [true, REVISION + 1]);
  const events = settingsEvents(home);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].action, events[0].by, events[0].quote, events[0].viaChat, events[0].reason, events[0].refilled, events[0].revision],
    ['migrate', SUPER, '다시 나눠 줘', true, '다시 실행', true, REVISION + 1]);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '세 번째', quote: QUOTE}, {by: SUPER, record}).error?.message ?? '', /바뀐 것 없음/);
});

test('N7 저장 잠금 안에서 비교 모드를 다시 확인하고, 백업은 그 뒤에 쓰며, 결과의 removedFrom은 잠금 안에서 본 값이다', () => {
  // 조건 확인(잠금 밖)과 저장(잠금 안) 사이에 파일이 바뀐 경우를 재현한다: 대시보드 응답을 읽는 가짜 안에서 파일을 고친다.
  const between = (home, edit) => clear({dashboard: {alive: () => true, read: () => {
    const value = fileJson(home); edit(value); writeSettings(home, value);
    return {runtime: {runnerSlots: 3}};
  }}});
  // 그 사이에 비교 모드가 켜졌다 → 저장하지 않고, 백업도 남기지 않는다.
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  const refused = attempt(home, WRITE, {migrate: between(home, value => { value.compare = {...value.compare, enabled: true}; })});
  assert.match(refused.error?.message ?? '', /비교 모드.*먼저 `kadan runners compare off`/);
  assert.equal(fs.existsSync(backupFile(home)), false, '백업은 비교 모드 확인 뒤에 쓴다');
  assert.equal(fileJson(home).machine, undefined);
  assert.deepEqual(settingsEvents(home), []);
  // 되돌리기도 잠금 안에서 다시 본다(되돌리기는 대시보드를 읽지 않으므로, 슈퍼감독 세션의 잠금 전 원장 읽기에서 켠다).
  const undoHome = migrated();
  started(undoHome, SUPER, 'super');
  const flip = clear({entries: () => {
    const value = fileJson(undoHome); value.compare = {...value.compare, enabled: true}; writeSettings(undoHome, value);
    return readLedger(undoHome);
  }});
  const undoRefused = attempt(undoHome, {undo: true, revision: REVISION + 1, reason: '되돌리기', quote: QUOTE}, {by: SUPER, migrate: flip});
  assert.match(undoRefused.error?.message ?? '', /비교 모드.*먼저 `kadan runners compare off`/);
  assert.ok(fileJson(undoHome).machine, '되돌리지 않았다');
  // 그 사이에 한 프리셋의 다섯 자리가 지워졌다 → 결과의 removedFrom은 잠금 안에서 실제로 지운 프리셋만이다.
  const racing = homeWith(opsShaped(), 'kadan-migrate-');
  const out = run(racing, WRITE, {migrate: between(racing, value => {
    for (const role of FIVE) { delete value.presets['비교-a'].roles[role]; delete value.presets['비교-a'].fallback?.[role]; }
  })});
  const [event] = settingsEvents(racing);
  assert.equal(out.removedFrom.includes('비교-a'), false);
  assert.deepEqual(out.removedFrom, Object.keys(event.removed));
});
test('N3 남은 기록 파일이 있으면 백업이 상했어도 그 기록의 지운 값으로 빠진 이주 사건을 채운다(지운 값은 남은 기록에 그대로 있다)', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-'), record = failOnce(home);
  assert.match(attempt(home, WRITE, {record}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fs.existsSync(pendingFile(home)), true);
  assert.equal(fs.statSync(pendingFile(home)).mode & 0o777, 0o600);
  fs.writeFileSync(backupFile(home), '');
  const second = run(home, {revision: REVISION + 1, reason: '다시'}, {record});
  assert.deepEqual([second.refilled, second.revision], [true, REVISION + 1]);
  const [event] = settingsEvents(home);
  assert.deepEqual(eventLine(event), ['migrate', REVISION + 1, true, false]);
  assert.deepEqual(event.removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch, '지운 값이 실린다');
  assert.deepEqual(Object.keys(event.removed), Object.keys(opsShaped().presets));
  assert.equal(fs.existsSync(pendingFile(home)), false);
});

// ── PR 4 2라운드 수정(기대값 표 P1~P3): 순서는 남은 기록(사건 전체) 쓰기 → 설정 교체 → 원장 → 남은 기록 치우기.
const settingsFileOf = home => path.join(home, 'runner-settings.json');
const pendingTmp = home => `${pendingFile(home)}.${process.pid}.tmp`;
// 설정 파일 교체(임시 파일을 rename한다) 지점에서 한 번 끊는다. when: 'after' = 교체 직후 중단, 'before' = 교체 전 중단.
// 목적지가 그 홈의 설정 파일인 rename만 끊는다(잠금 해제·남은 기록 쓰기도 rename을 쓴다).
function cutAtReplace(home, when, body) {
  const real = fs.renameSync;
  let cut = false;
  fs.renameSync = (from, to) => {
    if (!cut && to === settingsFileOf(home)) { cut = true; if (when === 'after') real(from, to); throw new Error('중단(주입)'); }
    return real(from, to);
  };
  try { return body(); } finally { fs.renameSync = real; }
}
// 새 설치로 만든 홈(machine 칸 있음).
function initHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-migrate-init-'));
  setPort(home, CLOSED_PORT);
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners: [{id: 'codex', spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"'}]}));
  initSettings(home, {by: '사람', reason: '새 설치', record: ledgerRecord(home)});
  return home;
}
// 네 동작: 이주, 되돌리기, 옛 키 정리, 새 설치 되돌리기. flags(revision)는 그 revision에서 치는 명령, line은 남을 사건의 꼴.
const OPERATIONS = [
  {name: '이주', make: () => homeWith(opsShaped(), 'kadan-migrate-'), flags: revision => ({revision, reason: '이주'}), action: 'migrate', cleanup: false},
  {name: '되돌리기', make: () => migrated(), flags: revision => ({undo: true, revision, reason: '되돌리기'}), action: 'migrate-undo', cleanup: false},
  {name: '옛 키 정리', make: () => { const home = migrated(); addLeftovers(home); return home; }, flags: revision => ({revision, reason: '정리'}), action: 'migrate', cleanup: true},
  {name: '새 설치 되돌리기', make: () => initHome(), flags: revision => ({undo: true, revision, reason: '되돌리기'}), action: 'migrate-undo', cleanup: false},
];

test('P1 (가) 설정 교체 직후 중단: 남은 기록이 교체 전에 쓰여 있어, 다시 실행하면 빠진 사건을 채우고 세 번째는 "바뀐 것 없음"이다(네 동작)', () => {
  for (const op of OPERATIONS) {
    const home = op.make(), revision = fileJson(home).revision, recorded = settingsEvents(home).length;
    const cut = cutAtReplace(home, 'after', () => attempt(home, op.flags(revision)));
    assert.match(cut.error?.message ?? '', /중단\(주입\)/, op.name);
    assert.equal(fileJson(home).revision, revision + 1, `${op.name}: 설정은 교체됐다`);
    assert.equal(settingsEvents(home).length, recorded, `${op.name}: 원장에는 아직 없다`);
    assert.equal(fs.existsSync(pendingFile(home)), true, `${op.name}: 남은 기록이 교체 전에 쓰였다`);
    assert.equal(fs.statSync(pendingFile(home)).mode & 0o777, 0o600, op.name);
    const text = fileText(home);
    const second = run(home, op.flags(revision + 1));
    assert.deepEqual([second.refilled, second.revision], [true, revision + 1], op.name);
    assert.equal(fileText(home), text, `${op.name}: 파일은 그대로다`);
    const events = settingsEvents(home);
    assert.equal(events.length, recorded + 1, op.name);
    assert.deepEqual(eventLine(events.at(-1)), [op.action, revision + 1, true, op.cleanup], op.name);
    if (op.cleanup) assert.deepEqual(events.at(-1).removed, LEFT_REMOVED, `${op.name}: 지운 값이 실린다`);
    if (op.name === '이주') assert.deepEqual(events.at(-1).removed['B-x'].roles.watch, opsShaped().presets['B-x'].roles.watch);
    assert.match(attempt(home, op.flags(revision + 1)).error?.message ?? '', /바뀐 것 없음/, op.name);
    assert.equal(settingsEvents(home).length, recorded + 1, op.name);
    assert.equal(fs.existsSync(pendingFile(home)), false, op.name);
  }
});

test('P1 (다) 남은 기록을 쓰지 못하면 설정을 바꾸지 않고 거절한다(파일·revision·원장 그대로, 네 동작)', () => {
  for (const op of OPERATIONS) {
    const home = op.make(), revision = fileJson(home).revision, recorded = settingsEvents(home).length, text = fileText(home);
    // 남은 기록을 쓰는 임시 파일 자리에 폴더를 두어 쓰기를 실패시킨다.
    fs.mkdirSync(pendingTmp(home));
    const refused = attempt(home, op.flags(revision));
    assert.match(refused.error?.message ?? '', /남은 기록.*쓰지 못/, op.name);
    assert.equal(fileText(home), text, `${op.name}: 설정 파일은 그대로다`);
    assert.equal(settingsEvents(home).length, recorded, op.name);
    assert.equal(fs.existsSync(pendingFile(home)), false, op.name);
    // 막힌 것을 치우면 같은 명령이 그대로 된다.
    fs.renameSync(pendingTmp(home), `${pendingTmp(home)}.moved`);
    assert.equal(run(home, op.flags(revision)).revision, revision + 1, op.name);
    assert.deepEqual(eventLine(settingsEvents(home).at(-1)), [op.action, revision + 1, false, op.cleanup], op.name);
  }
});

test('P1 설정 교체 전 중단: 남은 기록이 지금 파일과 맞지 않으면 버리고 정상으로 진행한다(가짜 사건을 채우지 않는다)', () => {
  // 교체 전에 끊겼다: 설정은 그대로이고 남은 기록(revision이 파일보다 큼)만 있다 → 버리고 정상으로 한다(네 동작).
  for (const op of OPERATIONS) {
    const home = op.make(), revision = fileJson(home).revision, recorded = settingsEvents(home).length, text = fileText(home);
    assert.match(cutAtReplace(home, 'before', () => attempt(home, op.flags(revision))).error?.message ?? '', /중단\(주입\)/, op.name);
    assert.equal(fileText(home), text, `${op.name}: 설정은 교체되지 않았다`);
    assert.equal(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8')).revision, revision + 1, op.name);
    const out = run(home, op.flags(revision));
    assert.deepEqual([out.revision, out.refilled], [revision + 1, undefined], `${op.name}: 채우기가 아니라 정상 실행이다`);
    assert.deepEqual(settingsEvents(home).slice(recorded).map(eventLine), [[op.action, revision + 1, false, op.cleanup]], op.name);
    assert.equal(fs.existsSync(pendingFile(home)), false, op.name);
  }
  // 교체 전에 끊긴 기록이 남은 채 다른 쓰기가 그 revision을 가져갔다 → 그 revision의 이주 사건을 지어내지 않는다.
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  assert.match(cutAtReplace(home, 'before', () => attempt(home, WRITE)).error?.message ?? '', /중단\(주입\)/);
  runnersCommand(['set', 'worker'], {runner: 'claude', model: 'claude-t-opus', effort: 'medium', revision: REVISION, reason: '다른 쓰기'},
    {home, by: '사람', kadanRole: null, record: ledgerRecord(home)});
  assert.equal(fileJson(home).revision, REVISION + 1);
  assert.equal(fileJson(home).machine, undefined);
  const out = run(home, {revision: REVISION + 1, reason: '이주'});
  assert.deepEqual([out.migrated, out.refilled, out.revision], [true, undefined, REVISION + 2]);
  assert.deepEqual(settingsEvents(home).map(event => [event.action, event.revision, event.refilled === true]),
    [['set', REVISION + 1, false], ['migrate', REVISION + 2, false]]);
});

test('P2 백업에서 빠진 이주 사건을 만들 때도 설정 읽기와 같은 정규화를 거친다: 옛 advisor 형식의 시니어가 정상 이주의 사건과 같게 실린다', () => {
  // 활성(B)·비활성(B-x) 프리셋의 시니어가 옛 이름 advisor(한 명짜리 객체)로 저장된 파일.
  const old = () => {
    const value = opsShaped();
    for (const name of ['B', 'B-x']) {
      const roles = value.presets[name].roles;
      roles.advisor = roles.senior[0];
      delete roles.senior;
    }
    return value;
  };
  const advisors = {B: opsShaped().presets.B.roles.senior[0], 'B-x': opsShaped().presets['B-x'].roles.senior[0]};
  // 정상 이주가 남기는 사건.
  const normal = homeWith(old(), 'kadan-migrate-');
  run(normal, WRITE);
  const [expected] = settingsEvents(normal);
  assert.deepEqual(expected.after.roles.senior, [advisors.B], '정상 이주는 옛 advisor를 시니어 목록으로 읽는다');
  assert.deepEqual(expected.removed['B-x'].roles.senior, [advisors['B-x']]);
  assert.ok(expected.differs.some(item => item.preset === 'B-x' && item.slot === 'senior'));
  // 같은 파일에서 원장 기록이 실패했고 남은 기록도 없다 → 백업에서 만든 사건이 정상 이주의 사건과 같다.
  const home = homeWith(old(), 'kadan-migrate-');
  assert.match(attempt(home, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  fs.renameSync(pendingFile(home), `${pendingFile(home)}.moved`);
  assert.equal(run(home, {revision: REVISION + 1, reason: '다시'}).refilled, true);
  const [event] = settingsEvents(home);
  assert.deepEqual(eventLine(event), ['migrate', REVISION + 1, true, false]);
  for (const key of ['from', 'before', 'after', 'removed', 'differs', 'backup']) assert.deepEqual(event[key], expected[key], key);
  assert.deepEqual(fileJson(home).machine.roles.senior, [advisors.B]);
});

test('P3 남은 기록 파일은 늘 권한 600이다: 임시 파일·최종 파일이 이미 644로 있어도', () => {
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  // 같은 호출이 쓸 임시 이름에 644 파일이 있고, 최종 이름에도 644 파일(지금 파일보다 앞선 revision의 기록이라 버려진다)이 있다.
  fs.writeFileSync(pendingTmp(home), 'x', {mode: 0o644});
  fs.chmodSync(pendingTmp(home), 0o644);
  fs.writeFileSync(pendingFile(home), JSON.stringify({kind: 'runner-settings', action: 'migrate', revision: REVISION + 50}), {mode: 0o644});
  fs.chmodSync(pendingFile(home), 0o644);
  assert.match(attempt(home, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fs.statSync(pendingFile(home)).mode & 0o777, 0o600);
  const kept = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
  assert.deepEqual([kept.action, kept.revision, typeof kept.removed], ['migrate', REVISION + 1, 'object']);
  assert.equal(fs.existsSync(pendingTmp(home)), false);
});

// ── PR 4 3라운드 수정(기대값 표 Q1): 남은 기록에는 "교체 뒤 설정 파일 내용의 sha256"이 함께 적히고, 다시 칠 때 지금 설정 파일의
// sha256이 그 값과 같을 때만 그 기록으로 빠진 사건을 채운다. 다르면 그 기록은 지금 파일의 결과가 아니므로 버리고 정상으로 간다.
const sha256File = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('Q1 남은 기록의 지문: 교체 직후 중단이면 남은 기록의 sha256이 지금 설정 파일과 같고, 채운 사건에는 지문 칸이 실리지 않는다(네 동작)', () => {
  for (const op of OPERATIONS) {
    const home = op.make(), revision = fileJson(home).revision;
    assert.match(cutAtReplace(home, 'after', () => attempt(home, op.flags(revision))).error?.message ?? '', /중단\(주입\)/, op.name);
    const kept = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
    assert.match(kept.settingsSha256 ?? '', /^[0-9a-f]{64}$/, op.name);
    assert.equal(kept.settingsSha256, sha256File(settingsFileOf(home)), `${op.name}: 교체 뒤 파일 내용의 지문이다`);
    assert.equal(run(home, op.flags(revision + 1)).refilled, true, op.name);
    const event = settingsEvents(home).at(-1);
    assert.deepEqual(eventLine(event), [op.action, revision + 1, true, op.cleanup], op.name);
    assert.equal(Object.hasOwn(event, 'settingsSha256'), false, `${op.name}: 원장 사건에는 지문을 싣지 않는다`);
  }
});

test('Q1 검수자 재현: 정리를 교체 전에 중단 → 다른 쓰기가 그 revision을 가져가고 그 원장 기록도 실패 → 정리를 다시 쳐도 하지 않은 정리를 원장에 적지 않는다', () => {
  const favorite = (home, revision, record) => runnersCommand(['favorite'], {set: '', revision, reason: '즐겨찾기 비우기'},
    {home, by: '사람', kadanRole: null, record});
  const prepare = () => {
    const home = migrated();
    addLeftovers(home);
    // 옛 키 정리를 설정 교체 직전에 중단한다: 설정은 그대로(revision 122)이고 남은 기록(정리, revision 123)만 있다.
    assert.match(cutAtReplace(home, 'before', () => attempt(home, {revision: REVISION + 1, reason: '정리'})).error?.message ?? '', /중단\(주입\)/);
    assert.equal(JSON.parse(fs.readFileSync(pendingFile(home), 'utf8')).revision, REVISION + 2);
    return home;
  };
  // 즐겨찾기 비우기가 revision 123을 가져가고 그 원장 기록은 실패한다(원장에는 그 revision의 사건이 없다).
  const home = prepare();
  assert.throws(() => favorite(home, REVISION + 1, failAlways), /원장 쓰기 실패/);
  assert.deepEqual([fileJson(home).revision, fileJson(home).favorites ?? []], [REVISION + 2, []]);
  assert.deepEqual(fileJson(home).presets.B.roles.watch, LEFT_WATCH, '정리는 일어나지 않았다');
  // 옛 revision으로 정리를 다시 친다: 채웠다고 하지 않고, 원장에 정리 사건을 적지 않는다.
  const stale = attempt(home, {revision: REVISION + 1, reason: '정리 다시'});
  assert.equal(stale.result?.refilled, undefined);
  assert.match(stale.error?.message ?? '', /설정이 바뀌었다\(현재 revision 123\)/);
  assert.deepEqual(settingsEvents(home).map(eventLine), [['migrate', REVISION + 1, false, false]], '하지 않은 정리를 적지 않는다');
  assert.equal(fs.existsSync(pendingFile(home)), false, '지금 파일의 결과가 아닌 남은 기록은 치운다');
  assert.deepEqual(fileJson(home).presets.B.roles.watch, LEFT_WATCH);
  // 지금 revision으로 치면 실제 정리가 한 번 일어나고, 정리 사건은 그 한 건뿐이다.
  const out = run(home, {revision: REVISION + 2, reason: '정리'});
  assert.deepEqual([out.migrated, out.refilled, out.revision], [true, undefined, REVISION + 3]);
  assert.deepEqual(settingsEvents(home).map(eventLine), [['migrate', REVISION + 1, false, false], ['migrate', REVISION + 3, false, true]]);
  assert.deepEqual(settingsEvents(home).at(-1).removed, LEFT_REMOVED);
  // 대조군: 즐겨찾기의 원장 기록이 성공하면 123에 즐겨찾기, 124에 정리만 남는다.
  const control = prepare();
  favorite(control, REVISION + 1, ledgerRecord(control));
  assert.match(attempt(control, {revision: REVISION + 1, reason: '정리 다시'}).error?.message ?? '', /설정이 바뀌었다/);
  run(control, {revision: REVISION + 2, reason: '정리'});
  assert.deepEqual(settingsEvents(control).map(event => [event.action, event.revision, event.refilled === true, event.cleanup === true]),
    [['migrate', REVISION + 1, false, false], ['favorite', REVISION + 2, false, false], ['migrate', REVISION + 3, false, true]]);
});

test('Q1 교체 뒤 설정 파일이 달라졌으면 남은 기록으로 채우지 않는다: 지문이 없는 옛 기록·내용이 바뀐 파일은 버리고 지금 파일 기준으로 간다', () => {
  // 이주의 원장 기록이 실패한 뒤 파일이 손으로 바뀌었다(출처 표시 삭제): 남은 기록의 지문과 다르므로 그 기록으로 채우지 않는다.
  const home = homeWith(opsShaped(), 'kadan-migrate-');
  assert.match(attempt(home, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  const value = fileJson(home);
  delete value.machine.migratedFrom;
  writeSettings(home, value);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '다시'}).error?.message ?? '', /바뀐 것 없음/);
  assert.deepEqual(settingsEvents(home), []);
  assert.equal(fs.existsSync(pendingFile(home)), false);
  // 지문 칸이 없는 남은 기록(이 규칙 전에 쓰인 것)도 버린다. 출처 표시와 검증된 백업이 있으면 그쪽으로 채운다.
  const old = homeWith(opsShaped(), 'kadan-migrate-');
  assert.match(attempt(old, WRITE, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  const {settingsSha256: _dropped, ...withoutHash} = JSON.parse(fs.readFileSync(pendingFile(old), 'utf8'));
  fs.writeFileSync(pendingFile(old), JSON.stringify({...withoutHash, removed: {}}));
  assert.equal(run(old, {revision: REVISION + 1, reason: '다시'}).refilled, true);
  const [event] = settingsEvents(old);
  assert.deepEqual(eventLine(event), ['migrate', REVISION + 1, true, false]);
  assert.deepEqual(Object.keys(event.removed), Object.keys(opsShaped().presets), '버린 기록의 값이 아니라 검증된 백업에서 읽은 값이다');
});

test('Q1 원장 기록이 실패한 정리 뒤에 다른 쓰기가 설정을 먼저 바꾸면, 그 정리 사건은 채워지지 않는다(지금 파일이 그 정리의 결과와 다르다)', () => {
  // 지문 규칙의 결과다: 남은 기록은 "교체 뒤 파일 그대로"일 때만 채운다. 원장 기록 실패를 보면 다른 설정 변경보다 먼저 다시 쳐야 한다.
  const home = migrated();
  addLeftovers(home);
  assert.match(attempt(home, {revision: REVISION + 1, reason: '정리'}, {record: failAlways}).error?.message ?? '', /원장 쓰기 실패/);
  assert.equal(fileJson(home).revision, REVISION + 2);
  assert.equal(fs.existsSync(pendingFile(home)), true);
  // 원장 기록이 성공한 다른 쓰기(즐겨찾기 비우기)가 끼어 설정이 바뀐다.
  runnersCommand(['favorite'], {set: '', revision: REVISION + 2, reason: '즐겨찾기 비우기'}, {home, by: '사람', kadanRole: null, record: ledgerRecord(home)});
  const again = attempt(home, {revision: REVISION + 3, reason: '정리 다시'});
  assert.equal(again.result?.refilled, undefined);
  assert.match(again.error?.message ?? '', /바뀐 것 없음/);
  assert.deepEqual(settingsEvents(home).map(event => [event.action, event.revision, event.cleanup === true]),
    [['migrate', REVISION + 1, false], ['favorite', REVISION + 3, false]], '정리 사건은 채워지지 않는다');
  assert.equal(fs.existsSync(pendingFile(home)), false, '남은 기록은 치워진다');
});

// ── PR 4 4라운드 수정(기대값 표 R1): 채우는 조건은 "지문 일치 그리고 그 revision의 원장 사건 없음" 둘 다다. 지문은 파일 내용이 같은지만
// 보므로, 다른 명령이 바이트까지 같은 파일을 만들고 그 원장 기록이 성공했으면 그 revision은 이미 그 명령의 것이다.
test('R1 검수자 재현: 정리를 교체 전에 중단 → 정상 내보내기·가져오기가 같은 바이트의 파일을 만들고 원장에 적힘 → 정리를 다시 쳐도 그 revision에 하지 않은 정리를 덧붙이지 않는다', async () => {
  const {exportPreset, importPreset} = await import('../src/runner-export.mjs');
  // 기계 공통 설정이 있고 프리셋 B-x에만 옛 감시 AI 키가 남은 홈.
  const home = migrated();
  const value = fileJson(home);
  value.presets['B-x'].roles.watch = c('codex', 'gpt-t-astra', 'high');
  writeSettings(home, value);
  // 정리를 설정 교체 직전에 중단한다: 남은 기록(정리, revision 123)에는 "정리 뒤 파일"의 지문이 적혀 있다.
  assert.match(cutAtReplace(home, 'before', () => attempt(home, {revision: REVISION + 1, reason: '정리'})).error?.message ?? '', /중단\(주입\)/);
  const kept = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
  assert.deepEqual([kept.action, kept.revision, kept.cleanup], ['migrate', REVISION + 2, true]);
  assert.notEqual(kept.settingsSha256, sha256File(settingsFileOf(home)));
  // B-x를 정상으로 내보낸 뒤 같은 프리셋을 정상으로 가져와 바꾼다. 내보내기는 옛 키를 싣지 않으므로 가져오기가 만든 파일이
  // 중단된 정리가 만들었을 파일과 바이트까지 같다. 가져오기와 그 원장 기록은 모두 성공한다.
  const data = exportPreset(home, {name: 'B-x'});
  assert.equal(Object.hasOwn(data.preset.roles, 'watch'), false);
  const imported = importPreset(home, {data, replace: true, revision: REVISION + 1, reason: '프리셋 가져오기', by: '사람', record: ledgerRecord(home)});
  assert.equal(imported.revision, REVISION + 2);
  assert.equal(sha256File(settingsFileOf(home)), kept.settingsSha256, '다른 명령이 같은 바이트의 파일을 만들었다');
  const rows = () => settingsEvents(home).map(eventLine);
  assert.deepEqual(rows(), [['migrate', REVISION + 1, false, false], ['preset-import', REVISION + 2, false, false]]);
  // 정리를 다시 친다(옛 revision으로도, 지금 revision으로도): 채웠다고 하지 않고, 그 revision에 정리 사건을 덧붙이지 않는다.
  const text = fileText(home);
  for (const revision of [REVISION + 1, REVISION + 2]) {
    const again = attempt(home, {revision, reason: '정리 다시'});
    assert.equal(again.result?.refilled, undefined, `revision ${revision}`);
    assert.match(again.error?.message ?? '', /바뀐 것 없음/, `revision ${revision}`);
    assert.deepEqual(rows(), [['migrate', REVISION + 1, false, false], ['preset-import', REVISION + 2, false, false]], '하지 않은 정리를 적지 않는다');
    assert.equal(fileText(home), text);
    assert.equal(fs.existsSync(pendingFile(home)), false, '그 revision이 이미 다른 사건의 것이면 남은 기록을 치운다');
  }
});

test('R1 남는 한계(고정): 다른 명령이 바이트까지 같은 파일을 만들었는데 그 명령의 원장 기록이 실패했으면, 지문도 같고 그 revision에 사건도 없어 남은 기록으로 채운다', async () => {
  // 파일과 원장만으로는 가릴 수 없는 경우다. 채워지는 사건의 지운 값은 그 revision에서 실제로 없어진 값이고, 어긋나는 것은
  // "어느 명령이 했는가"뿐이다(가져오기 사건은 원장에 없다).
  const {exportPreset, importPreset} = await import('../src/runner-export.mjs');
  const home = migrated();
  const value = fileJson(home);
  value.presets['B-x'].roles.watch = c('codex', 'gpt-t-astra', 'high');
  writeSettings(home, value);
  assert.match(cutAtReplace(home, 'before', () => attempt(home, {revision: REVISION + 1, reason: '정리'})).error?.message ?? '', /중단\(주입\)/);
  const kept = JSON.parse(fs.readFileSync(pendingFile(home), 'utf8'));
  const data = exportPreset(home, {name: 'B-x'});
  assert.throws(() => importPreset(home, {data, replace: true, revision: REVISION + 1, reason: '프리셋 가져오기', by: '사람', record: failAlways}), /원장 쓰기 실패/);
  assert.equal(sha256File(settingsFileOf(home)), kept.settingsSha256);
  assert.deepEqual(settingsEvents(home).map(eventLine), [['migrate', REVISION + 1, false, false]]);
  const again = run(home, {revision: REVISION + 2, reason: '정리 다시'});
  assert.deepEqual([again.refilled, again.revision], [true, REVISION + 2]);
  const events = settingsEvents(home);
  assert.deepEqual(events.map(eventLine), [['migrate', REVISION + 1, false, false], ['migrate', REVISION + 2, true, true]]);
  assert.deepEqual(events[1].removed, {'B-x': {roles: {watch: c('codex', 'gpt-t-astra', 'high')}, fallback: {}}});
});
// ── main 합치기(PR #535 뒤, 기대값 표 W1): 이주 명령의 대시보드 포트는 요청하는 쪽의 포트 풀기(dashboardRequestPort)로 푼다.
// 시험 실행 중 포트를 정하지 않은 격리 홈이면 대시보드에 요청하기 전에 멈춘다(기본 포트 8790 = 운영 대시보드로 가지 않는다).
test('W1 시험 실행 중 포트를 정하지 않은 격리 홈: 이주 명령의 대시보드 확인이 요청 전에 멈춘다(미리 보기·이주 모두)', () => {
  // 아래 실행이 운영 포트로 가지 않게, 실행 전에 두 가지를 본다: 시험 표시가 켜져 있고, 이주 명령이 포트를 푸는 길이 그 함수 하나다.
  assert.equal(process.env.KADAN_TEST_RUN, '1', 'tests/run.mjs가 넣는 시험 표시');
  const source = fs.readFileSync(new URL('../src/runner-migrate.mjs', import.meta.url), 'utf8');
  assert.equal(/dashboardCommand\(/.test(source), false, '띄우는 쪽의 포트 풀기(dashboardCommand)를 쓰지 않는다');
  assert.match(source, /read: \(\) => readDashboardSummary\(dashboardRequestPort\(\{home\}\)\)/);
  const UNSET = /시험 중 대시보드 포트 미지정 — 격리 홈 quickstart\.json에 포트를 적으세요/;
  for (const session of [false, true]) {
    // 포트를 적지 않은 격리 홈(이 파일의 다른 시험과 달리 setPort를 거치지 않는다).
    const home = plainHome(opsShaped(), 'kadan-migrate-noport-');
    assert.equal(fs.existsSync(configPath(home)), false);
    assert.throws(() => dashboardRequestPort({home}), UNSET);
    // 읽기는 가짜를 넣지 않는다(기본 길). 세션 유무만 넣는다.
    const migrate = {now: NOW, watchProcesses: () => [], dashboard: {alive: () => session}};
    const text = fileText(home);
    const dry = run(home, {'dry-run': true}, {migrate});
    assert.equal(dry.checks.dashboard.ok, false, `세션 ${session}`);
    assert.match(dry.checks.dashboard.reason, UNSET, `세션 ${session}`);
    assert.equal(dry.ready, false);
    assert.match(attempt(home, WRITE, {migrate}).error?.message ?? '', UNSET, `세션 ${session}`);
    assert.equal(fileText(home), text, '설정은 그대로다');
    assert.deepEqual(settingsEvents(home), []);
    assert.equal(fs.existsSync(backupFile(home)), false);
  }
});
