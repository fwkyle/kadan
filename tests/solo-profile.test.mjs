// 자유 세션(solo) PR 1: 프로필 저장·지침·첫 안내, 이름 검사와 거울 규칙, Stop 훅 제외와 프로필 환경값,
// 조직 경계(배정·전송·연결 우편), take 차단. 격리 홈만 쓰고 역할 이름은 모두 가짜다(운영 이름 없음).
// 실물 tmux·CLI 왕복은 solo-profile-cli.test.mjs. 감시 경보 제외는 watch-choice-dialog·watch-queued-input·watch-notify-hold 시험.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ROLE_PROFILES, START_ROLE_PROFILES, SUMMARY_PROFILES, validateRoleProfile, validateStartProfile, startRoleProfile,
  composeRoleInstructions, readRoleInstructionsConfig} from '../src/role-instructions.mjs';
import {briefSkipReason} from '../src/start-brief.mjs';
import {SOLO_PROFILE, SOLO_REFUSED, isSoloRole, isSoloRoleAt, assertNotSoloAssignee, assertNotSoloDispatch, assertNotSoloLinkedMail,
  soloNameRefusal, soloNameReuseRefusal, soloTakeInsideRefusal, soloTakeConflict} from '../src/solo-guard.mjs';
import {soloTakeOutsideRefusal} from '../src/solo-take.mjs';
import {paneConversationTrace} from '../src/role-conversation.mjs';
import {withStopHook, writeClaudeSettings, claudeSettingsPath} from '../src/stop-hook-settings.mjs';
import {fillLaunchCommand} from '../src/runner-settings.mjs';
import {buildTmuxCreateArgv} from '../src/floor-tmux.mjs';
import {makeHerdrFloor} from '../src/floor-herdr.mjs';
import {handleStopHook} from '../src/stop-hook.mjs';
import {readSpool} from '../src/stop-hook-spool.mjs';
import {compactReminder} from '../src/stop-hook-context.mjs';
import {recoveryLaunch} from '../src/recovery-launch.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {settingsWith} from './helpers/runner-table.mjs';
import {runWatch} from './helpers/watch-runner.mjs';
import {reopenDeps} from '../src/commands/reopen.mjs';
import {createHash} from 'node:crypto';

const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `kadan-solo-${name}-`));
const SOLO = 'memo-free', ORG = 'qa-team-w';
const start = (role, roleProfile, extra = {}) => ({kind: 'start', floor: 'tmux', role, session: `kadan-${role}`, panePid: '100',
  cmd: 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"', ...(roleProfile ? {roleProfile} : {}), ...extra});
const refused = pattern => error => error.code === SOLO_REFUSED && error.exitCode === 2 && error.delivery === 'not-sent'
  && pattern.test(error.message);

test('프로필 목록: 시작 기록은 6종, 지침 틀·요약·설정 roles는 5종 그대로', () => {
  assert.equal(SOLO_PROFILE, 'solo');
  assert.deepEqual(ROLE_PROFILES, ['secretary', 'super', 'conductor', 'worker', 'reviewer']);
  assert.deepEqual(START_ROLE_PROFILES, [...ROLE_PROFILES, 'solo']);
  assert.equal(SUMMARY_PROFILES.has('solo'), false);
  assert.equal(validateStartProfile('solo'), 'solo');
  assert.throws(() => validateStartProfile('free'), /secretary\|super\|conductor\|worker\|reviewer\|solo 중 하나/);
  assert.throws(() => validateRoleProfile('solo'), /profile/);
  for (const name of ['solo.md', 'solo-summary.md']) {
    assert.equal(fs.existsSync(new URL(`../skills/kadan-conductor/references/role-templates/${name}`, import.meta.url)), false, `${name}은 만들지 않는다`);
  }
});

test('시작 프로필: --profile solo를 받고, 살아 있는 solo에 다시 붙으면 solo를 잇고, 프로필은 바꾸지 못한다', () => {
  const home = tmp('start');
  assert.equal(startRoleProfile({home, role: SOLO, profile: 'solo'}), 'solo');
  assert.equal(startRoleProfile({home, role: SOLO, previous: {roleProfile: 'solo'}, reusing: true}), 'solo');
  assert.throws(() => startRoleProfile({home, role: SOLO, profile: 'worker', previous: {roleProfile: 'solo'}, reusing: true}),
    /재사용 세션의 profile을 바꿀 수 없습니다/);
  assert.throws(() => startRoleProfile({home, role: SOLO, profile: 'solo', previous: {roleProfile: 'worker'}, reusing: true}),
    /재사용 세션의 profile을 바꿀 수 없습니다/);
});

test('설정 roles의 solo는 거절한다(설정으로 solo를 만들지 못한다)', () => {
  const home = tmp('roles');
  fs.writeFileSync(path.join(home, 'role-instructions.json'), JSON.stringify({version: 1, roles: {[SOLO]: 'solo'}}));
  assert.throws(() => readRoleInstructionsConfig(home), /profile/);
  assert.throws(() => startRoleProfile({home, role: SOLO}), /profile/);
});

test('지침 미적용: 시작 기록이 solo면 보내는 쪽이 프로필을 넘겨도 지침·카드 계약을 붙이지 않는다', () => {
  const home = tmp('instructions');
  const entries = [start(SOLO, 'solo')];
  for (const profile of [undefined, 'solo', 'worker']) {
    const out = composeRoleInstructions({home, role: SOLO, message: '본문', profile, entries, cards: []});
    assert.equal(out.instructions, null, String(profile));
    assert.equal(out.message, '본문');
    assert.deepEqual(out.metadata, {status: 'not-applied', reason: 'solo'});
  }
  // 대조: 같은 꼴의 작업자 시작 기록에는 지침이 붙는다.
  const worker = composeRoleInstructions({home, role: ORG, message: '본문', entries: [start(ORG, 'worker')], cards: []});
  assert.equal(worker.metadata.status, 'applied');
  // 꺼진 solo(마지막이 stop)에게 명시로 준 solo도 지침 없음이다.
  const stopped = [...entries, {kind: 'stop', role: SOLO, session: `kadan-${SOLO}`}];
  assert.equal(composeRoleInstructions({home, role: SOLO, message: 'm', profile: 'solo', entries: stopped, cards: []}).instructions, null);
});

test('첫 안내 없음: solo는 시작 안내 우편을 건너뛴다', () => {
  const base = {reusing: false, noPrompt: false, cmd: 'claude --model x'};
  assert.equal(briefSkipReason({...base, roleProfile: 'worker'}), null);
  assert.equal(briefSkipReason({...base, roleProfile: 'solo'}), 'solo');
});

test('solo 판정: 가장 최근 시작 기록의 프로필로 본다(꺼진 뒤에도 같다)', () => {
  const entries = [start(SOLO, 'worker'), start(SOLO, 'solo'), {kind: 'stop', role: SOLO}, start(ORG, 'solo'), start(ORG, 'worker')];
  assert.equal(isSoloRole(entries, SOLO), true);
  assert.equal(isSoloRole(entries, ORG), false);
  assert.equal(isSoloRole(entries, 'nobody'), false);
  assert.equal(isSoloRole(entries, undefined), false);
  const home = tmp('ledger');
  appendLedger(start(SOLO, 'solo'), home);
  assert.equal(isSoloRoleAt(home, SOLO), true);
  assert.equal(isSoloRoleAt(home, ORG), false);
});

test('이름 검사 여섯 가지와 카단 기반 세션 이름', () => {
  const ok = {role: SOLO, entries: [], hierarchy: {'p-감독': '@user'}, cards: [], works: [], env: {}};
  assert.equal(soloNameRefusal(ok), null);
  const no = (change, pattern) => {
    const message = soloNameRefusal({...ok, ...change});
    assert.match(message ?? '', pattern, JSON.stringify(change.role ?? Object.keys(change)));
    assert.match(message, /^자유 세션\(solo\) 이름으로 쓸 수 없다: /u);
  };
  // 1. 감독 꼴
  for (const role of ['p-감독', 'p-슈퍼감독', 'p-감독-2', '감독']) no({role}, /감독으로 읽힌다/u);
  // 2. 조직 낱말
  for (const role of ['p-작업자', 'p-검수자-2', '감독실', '비서실']) no({role}, /조직 역할로 읽는다/u);
  // 3. 사용자 주소
  for (const role of ['사람', '사용자']) no({role}, /사용자 주소/u);
  // 0. 정규화하면 다른 이름이 되는 이름은 맨 먼저 거절한다(1차 검수 재현: 'watch!' → 세션 kadan-watch, 'alpha!' → 선배정 우회,
  //    'qa.note' → 창 안 역할 값이 qa-note가 되어 내부 take 거절을 비켜 감). '@…' 주소도 이 규칙에 먼저 걸린다.
  for (const role of ['watch!', 'alpha!', 'qa.note', 'memo free', '-memo', 'memo-', '@user', '@someone', '감독!', 'p/작업자']) {
    no({role}, /글자·숫자·_·-만 쓸 수 있다/u);
  }
  // 정규화해도 그대로인 이름은 이 규칙에 걸리지 않는다.
  for (const role of ['memo_free', 'memo-2', '메모장', 'a1']) assert.equal(soloNameRefusal({...ok, role}), null, role);
  no({role: 'owner-name', env: {KADAN_USER_NAMES: 'owner-name'}}, /사용자 주소/u);
  // 카단 기반 세션
  for (const role of ['대시보드', '디코', 'watch']) no({role}, /카단 기반 세션/u);
  // 4. 관계표에 상위·하위로 있음
  no({hierarchy: {[SOLO]: 'p-감독'}}, /관계표에 상위나 하위로/u);
  no({hierarchy: {child: SOLO}}, /관계표에 상위나 하위로/u);
  // 5. 다른 프로필로 쓴 적
  no({entries: [start(SOLO, 'worker'), {kind: 'stop', role: SOLO}]}, /자유 세션이 아닌 프로필로 쓴 적/u);
  no({entries: [start(SOLO, null)]}, /자유 세션이 아닌 프로필로 쓴 적/u);
  assert.equal(soloNameRefusal({...ok, entries: [start(SOLO, 'solo'), {kind: 'stop', role: SOLO}]}), null, 'solo로만 쓴 이름은 다시 쓴다');
  // 6. 일이 배정된 이름
  no({cards: [{key: 'r/c1', role: SOLO, status: 'assigned'}]}, /끝나지 않은 카드 r\/c1의 담당자/u);
  assert.equal(soloNameRefusal({...ok, cards: [{key: 'r/c1', role: SOLO, status: 'done'}]}), null);
  no({works: [{key: 'r/w1', owner: SOLO, status: 'open'}]}, /열린 업무 r\/w1의 책임자/u);
  assert.equal(soloNameRefusal({...ok, works: [{key: 'r/w1', owner: SOLO, status: 'done'}]}), null);
  // 6-2. 차례(turnOwner)로 먼저 적힌 이름도 같다(담당자·책임자가 다른 사람이어도).
  no({cards: [{key: 'r/c2', role: ORG, turnOwner: SOLO, status: 'assigned'}]}, /끝나지 않은 카드 r\/c2의 차례\(turnOwner\)로 적힌 이름이다/u);
  no({cards: [{key: 'r/c2', turnOwner: SOLO, status: 'draft'}]}, /끝나지 않은 카드 r\/c2의 차례\(turnOwner\)/u);
  assert.equal(soloNameRefusal({...ok, cards: [{key: 'r/c2', role: ORG, turnOwner: SOLO, status: 'cancelled'}]}), null);
  no({works: [{key: 'r/w2', owner: ORG, turnOwner: SOLO, status: 'open'}]}, /열린 업무 r\/w2의 차례\(turnOwner\)로 적힌 이름이다/u);
  no({works: [{key: 'r/w2', owner: ORG, turnOwner: SOLO, status: 'hold'}]}, /열린 업무 r\/w2의 차례\(turnOwner\)/u);
  assert.equal(soloNameRefusal({...ok, works: [{key: 'r/w2', owner: ORG, turnOwner: SOLO, status: 'done'}]}), null);
  assert.equal(soloNameRefusal({...ok, cards: [{key: 'r/c3', role: ORG, turnOwner: ORG, status: 'assigned'}],
    works: [{key: 'r/w3', owner: ORG, turnOwner: ORG, status: 'open'}]}), null, '남의 차례는 걸지 않는다');
  assert.equal(soloNameRefusal({...ok, hierarchy: null}), null, '관계표가 없으면 4번은 걸 것이 없다');
});

test('거울 규칙: 마지막 시작 기록이 solo인 이름은 다른 프로필·프로필 없음으로 새로 띄우지 못한다', () => {
  const entries = [start(SOLO, 'solo'), {kind: 'stop', role: SOLO}];
  assert.match(soloNameReuseRefusal({role: SOLO, entries, profile: 'worker'}), /--profile worker로 새로 띄울 수 없다/u);
  assert.match(soloNameReuseRefusal({role: SOLO, entries, profile: undefined}), /프로필 없이 새로 띄울 수 없다/u);
  assert.equal(soloNameReuseRefusal({role: SOLO, entries, profile: 'solo'}), null);
  assert.equal(soloNameReuseRefusal({role: ORG, entries, profile: 'worker'}), null);
});

test('깨우기(wake)의 관계표 등록: solo는 올리지 않고, 작업자는 지금처럼 만든 쪽 아래로 올린다', () => {
  const home = tmp('wake');
  const hierarchy = path.join(home, 'parents.json');
  fs.writeFileSync(hierarchy, JSON.stringify({'p-lead': '@user'}));
  appendLedger({kind: 'hierarchy-loaded', path: hierarchy, hash: createHash('sha256').update(fs.readFileSync(hierarchy)).digest('hex'), pid: 100}, home);
  const deps = reopenDeps(home, {env: {KADAN_HOME: home, KADAN_ROLE: 'p-lead', KADAN_WINDOW: 'none'}, hidden: true});
  const solo = deps.register({role: SOLO, cmd: 'claude --model m', roleProfile: 'solo'});
  assert.equal(solo.registered, false);
  assert.match(solo.reason, /자유 세션\(solo\)은 관계표에 올리지 않음/u);
  assert.deepEqual(JSON.parse(fs.readFileSync(hierarchy, 'utf8')), {'p-lead': '@user'});
  const worker = deps.register({role: ORG, cmd: 'claude --model m', roleProfile: 'worker'});
  assert.equal(worker.registered, true, JSON.stringify(worker));
  assert.equal(JSON.parse(fs.readFileSync(hierarchy, 'utf8'))[ORG], 'p-lead');
});

// ---- Stop 훅 제외와 프로필 환경값 ----
const CLAUDE = 'claude --model claude-haiku-5-5 --effort low';

test('Stop 훅 미부착: solo면 명령 그대로, 다른 프로필·프로필 없음은 지금처럼 붙는다', () => {
  const home = tmp('hook');
  writeClaudeSettings(home);
  const hooked = `claude --settings '${claudeSettingsPath(home)}' --model claude-haiku-5-5 --effort low`;
  assert.equal(withStopHook(CLAUDE, home), hooked);
  assert.equal(withStopHook(CLAUDE, home, () => {}, {roleProfile: 'worker'}), hooked);
  assert.equal(withStopHook(CLAUDE, home, () => {}, {roleProfile: 'solo'}), CLAUDE);
  // 설정 표 명령: 프로필을 주지 않으면 글자까지 지금과 같다.
  const settings = settingsWith(), value = {runner: 'codex', model: 'm', effort: 'low'};
  assert.equal(fillLaunchCommand(settings, value, {roleProfile: 'solo'}), fillLaunchCommand(settings, value));
  // 복원(로티 탭 다시 붙이기): solo 세대의 복원 명령에도 붙이지 않는다.
  const command = "'/tools/claude' '--resume' '22222222-2222-4222-8222-222222222222' '--model' 'opus' '--effort' 'medium'";
  const worker = recoveryLaunch({command, start: {cmd: 'claude --model opus --effort medium', roleProfile: 'worker'}, home});
  assert.match(worker.launch, /--settings/);
  const solo = recoveryLaunch({command, start: {cmd: 'claude --model opus --effort medium', roleProfile: 'solo'}, home});
  assert.doesNotMatch(solo.launch, /--settings/);
});

test('프로필 환경값: tmux 생성 인자에 KADAN_ROLE_PROFILE을 싣고(없으면 넣지 않음) 기존 인자 순서는 그대로다', () => {
  const base = {session: 'kadan-x', role: 'x', cwd: '/x', cmd: 'claude', home: '/h/k'};
  const plain = buildTmuxCreateArgv(base), solo = buildTmuxCreateArgv({...base, roleProfile: 'solo'});
  assert.equal(plain.some(word => word.startsWith('KADAN_ROLE_PROFILE=')), false);
  const at = solo.indexOf('KADAN_ROLE_PROFILE=solo');
  assert.ok(at > 0 && solo[at - 1] === '-e');
  assert.deepEqual(solo.slice(at - 5, at - 1), ['-e', 'KADAN_ROLE=x', '-e', 'KADAN_HOME=/h/k']);
  // 그 한 쌍과 마지막 명령 말고는 같다. 프로필 없는 세션의 명령만 tmux 서버 전역 환경에 남은 프로필 표시를 지운다(unset).
  assert.deepEqual(solo.filter((_, i) => i !== at && i !== at - 1).slice(0, -1), plain.slice(0, -1), '그 한 쌍과 명령 말고는 같다');
  assert.equal(plain.at(-1), 'unset TMUX TMUX_PANE KADAN_ROLE_PROFILE; claude');
  assert.equal(solo.at(-1), 'unset TMUX TMUX_PANE; claude');
  assert.ok(buildTmuxCreateArgv({...base, roleProfile: 'worker'}).includes('KADAN_ROLE_PROFILE=worker'));
});

test('프로필 환경값(시험 바닥 herdr): 부모의 값을 자식 프로필로 덮어쓰고, 프로필이 없으면 지운다', () => {
  const applied = [];
  const rpc = (_socket, method, params) => {
    if (method === 'workspace.create') return {workspace: {workspace_id: 'ws'}, tab: {tab_id: 'tab'}};
    if (method === 'layout.apply') { applied.push(params); return {layout: {tab_id: 'tab', root: {pane_id: 'pane'}}}; }
    if (method === 'session.snapshot') return {snapshot: {panes: [{workspace_id: 'ws', tab_id: 'tab', pane_id: 'pane', terminal_id: 'term', cwd: '/tmp/project'}]}};
    if (method === 'pane.process_info') return {process_info: {shell_pid: 789}};
    throw new Error(method);
  };
  const create = (parentProfile, roleProfile) => {
    const env = {KADAN_HOME: process.env.KADAN_HOME, KADAN_HERDR_SOCKET: '/tmp/sessions/solo/herdr.sock', KADAN_ROLE: 'parent',
      ...(parentProfile ? {KADAN_ROLE_PROFILE: parentProfile} : {})};
    makeHerdrFloor({env, rpc, entries: () => []}).create({session: 'kadan-child', role: 'child', cwd: '/tmp/project',
      cmd: 'codex --model "fixture-model"', ...(roleProfile ? {roleProfile} : {})});
    return applied.at(-1).root.env;
  };
  assert.equal(create('conductor', 'solo').KADAN_ROLE_PROFILE, 'solo', '감독이 띄운 solo');
  assert.equal(create('solo', 'worker').KADAN_ROLE_PROFILE, 'worker', 'solo가 띄운 작업자');
  assert.equal('KADAN_ROLE_PROFILE' in create('solo', undefined), false, 'solo가 띄운 프로필 없는 세션은 solo 값을 물려받지 않는다');
  assert.equal(create(undefined, 'solo').KADAN_ROLE_PROFILE, 'solo');
});

test('전역 Stop 훅: solo면 완료 기록 0건·압축 재안내 없음·원장 조회 없음(다른 프로필은 지금처럼 기록한다)', async () => {
  const home = tmp('spool');
  const input = JSON.stringify({hook_event_name: 'Stop', session_id: 's1', last_assistant_message: ['끝', ['KADAN:DONE', 'a', 'ok'].join(' ')].join('\n')});
  assert.equal(handleStopHook(input, {KADAN_ROLE: SOLO, KADAN_HOME: home, KADAN_ROLE_PROFILE: 'solo'}), 0);
  assert.equal(readSpool(home).length, 0);
  assert.equal(handleStopHook(input, {KADAN_ROLE: ORG, KADAN_HOME: home, KADAN_ROLE_PROFILE: 'worker'}), 1);
  assert.equal(readSpool(home).length, 1, '대조: 작업자는 기록한다');
  // 압축 재안내: 경계가 있는 대화 기록이라도 solo면 조회·선점 파일 없이 끝난다.
  const file = path.join(home, 't.jsonl');
  const boundary = {type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: new Date(Date.now() - 5000).toISOString()};
  fs.writeFileSync(file, [{type: 'user'}, boundary, {type: 'assistant'}].map(row => JSON.stringify(row)).join('\n') + '\n');
  const stop = JSON.stringify({hook_event_name: 'Stop', session_id: 's1', transcript_path: file, last_assistant_message: '규칙', stop_hook_active: false});
  let lookups = 0;
  const lookup = async () => { lookups++; return {keys: ['r/exec-1'], panePid: '100'}; };
  const before = fs.readdirSync(home).sort();
  assert.equal(await compactReminder(stop, {KADAN_ROLE: SOLO, KADAN_HOME: home, KADAN_ROLE_PROFILE: 'solo'}, {lookup, owns: () => true}), null);
  assert.equal(lookups, 0);
  assert.deepEqual(fs.readdirSync(home).sort(), before, '선점 파일·폴더를 만들지 않는다');
  assert.ok(await compactReminder(stop, {KADAN_ROLE: ORG, KADAN_HOME: home, KADAN_ROLE_PROFILE: 'worker'}, {lookup, owns: () => true}),
    '대조: 작업자는 재안내한다');
  assert.equal(lookups, 1);
});

// ---- 감시: 그대로 남는 것 ----
test('감시: solo에게도 미확인 질문 우편 재알림은 작업자와 똑같이 간다', async () => {
  const reminders = async profile => {
    const session = 'kadan-mail-target';
    const entry = {kind: 'start', role: 'mail-target', session, panePid: 1, t: '2026-09-05T00:00:00.000Z', ...(profile ? {roleProfile: profile} : {})};
    const unread = {kind: 'send', mailId: 'q1', role: 'mail-target', by: 'boss', expectReply: true, t: '2026-09-04T23:50:00.000Z'};
    const stop = new Error('test cycle boundary'), records = [], sent = [], alerts = [];
    let cycle = 0;
    await assert.rejects(() => runWatch({
      floor: {list: () => [{session, pid: 1, alive: true}], read: () => 'healthy', alive: () => true},
      readEntries: () => [entry, unread, ...records], sendAlert: (...args) => alerts.push(args),
      sendMailReminder: (...args) => sent.push(args), record: e => records.push(e),
      intervalMs: 1000, stallN: 100, routes: {}, superRole: null,
      now: () => Date.parse(entry.t) + cycle * 1000, print: () => {},
      spawn: command => {
        if (command === 'sleep') { if (++cycle === 4) throw stop; }
        if (command === 'memory_pressure') return {status: 0, stdout: 'System-wide memory free percentage: 80%'};
        if (command === 'sysctl') return {status: 0, stdout: 'total = 0.00M used = 0.00M free = 0.00M'};
        return {status: 0, stdout: ''};
      },
    }), error => error === stop);
    return sent.map(([role]) => role);
  };
  const worker = await reminders('worker');
  assert.deepEqual(worker, ['mail-target'], '대조: 작업자는 재알림 1건');
  assert.deepEqual(await reminders('solo'), worker);
});

// ---- 조직 경계 ----
function workHome() {
  const home = tmp('org');
  workCommand(['create', 'r/work-a'], {title: '업무', goal: '결과', scope: '범위', acceptance: '조건', owner: 'p-lead',
    'repo-path': home, board: '시험판'}, {home, by: 'p-lead'});
  appendLedger(start(SOLO, 'solo'), home);
  appendLedger(start(ORG, 'worker'), home);
  const body = path.join(home, 'body.md'), rules = path.join(home, 'rules.md');
  fs.writeFileSync(rules, '# 규칙\n');
  fs.writeFileSync(body, `# 지시\n\n## 읽고 시작할 것\n- ${rules} — 규칙\n`);
  return {home, body, works: new WorkStore(home), cards: new CardStore(home)};
}

test('배정 네 입구: solo에게는 업무 책임·실행 배정·카드 담당을 선제 거절하고 아무것도 쓰지 않는다', () => {
  const {home, body, works, cards} = workHome();
  const context = {home, by: 'p-lead', send: () => { throw new Error('시험: 거절인데 전송을 불렀다'); }};
  const counts = () => [works.listLatest().length, works.get('r/work-a').revision, cards.listSummaries().length, readLedger(home).length];
  const before = counts();
  // 1. work create --owner
  assert.throws(() => workCommand(['create', 'r/work-b'], {title: 't', goal: 'g', scope: 's', acceptance: 'a', owner: SOLO,
    'repo-path': home, board: '시험판'}, context), refused(/업무 책임\(owner\)을 맡길 수 없다/u));
  // 2. work update --owner
  assert.throws(() => workCommand(['update', 'r/work-a'], {revision: '1', owner: SOLO, note: '바꿈'}, context),
    refused(/업무 책임\(owner\)을 맡길 수 없다/u));
  // 3. work execute --assign: 초안 실행을 남기지 않는다.
  assert.throws(() => workCommand(['execute', 'r/work-a'], {revision: '1', phase: 'implementation', round: '1', title: '구현',
    'body-file': body, note: '발령', assign: SOLO, dispatch: '지시'}, context), refused(/실행을 배정할 수 없다/u));
  // 4. card update --role
  const card = cards.create({repo: 'r', id: 'card-a', repoPath: home, body: '# 지시'});
  const afterCard = counts();
  assert.throws(() => cardCommand(['update', card.key], {revision: String(card.revision), role: SOLO, note: '배정'}, {home, by: 'p-lead'}),
    refused(/카드를 배정할 수 없다/u));
  assert.deepEqual(counts(), afterCard);
  assert.deepEqual(afterCard, [before[0], before[1], before[2] + 1, before[3]], '거절된 세 명령은 업무·실행·원장을 바꾸지 않았다');
  assert.equal(cards.get(card.key).role ?? null, null);
  // 대조: 조직 역할에게는 그대로 된다.
  assert.equal(workCommand(['update', 'r/work-a'], {revision: '1', owner: ORG, note: '바꿈'}, context).owner, ORG);
});

test('전송 직전(두 번째 문): 배정 뒤 그 이름이 solo가 됐으면 카드 발령을 보내지 않는다. 일반 우편은 이 문을 거치지 않는다', () => {
  const entries = [start(SOLO, 'solo')];
  assert.throws(() => assertNotSoloDispatch(entries, SOLO), refused(/카드 발령을 보내지 않는다/u));
  assert.doesNotThrow(() => assertNotSoloDispatch([start(ORG, 'worker')], ORG));
  // 실제 전송 함수: 배정 입구를 거치지 않고 카드 저장소에 직접 배정한 뒤 보낸다.
  const home = tmp('send');
  const cards = new CardStore(home);
  const card = cards.create({repo: 'r', id: 'card-s', repoPath: home, body: '# 지시'});
  cards.update(card.key, {status: 'assigned', role: SOLO, board: 'p', scope: '범위', rallyId: 'rally', rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: card.revision, note: '직접 배정'});
  appendLedger(start(SOLO, 'solo'), home);
  const sent = [];
  const floor = {name: 'tmux', alive: () => true, pid: () => '100', read: () => '› ', send: (name, message) => { sent.push(message); return {}; }};
  const before = readLedger(home).length;
  assert.throws(() => guardedSend({floor, session: `kadan-${SOLO}`, role: SOLO, message: '발령', taskId: 'card-s', recordedPid: '100',
    env: {KADAN_HOME: home, KADAN_ROLE: 'p-lead'}, readEntries: () => readLedger(home), record: entry => appendLedger(entry, home)}),
    refused(/카드 발령을 보내지 않는다/u));
  assert.deepEqual(sent, []);
  assert.equal(readLedger(home).length, before, '원장에 아무것도 더하지 않는다');
});

test('업무·실행 연결 우편은 solo에게 보내지 않고, 연결 없는 우편은 통과한다', () => {
  const entries = [start(SOLO, 'solo'), start(ORG, 'worker')];
  assert.throws(() => assertNotSoloLinkedMail(entries, SOLO, {work: 'r/work-a'}), refused(/--work·--execution/u));
  assert.throws(() => assertNotSoloLinkedMail(entries, SOLO, {execution: 'r/exec-1'}), refused(/연결 없이 kadan mail memo-free <본문>/u));
  assert.doesNotThrow(() => assertNotSoloLinkedMail(entries, SOLO, {}));
  assert.doesNotThrow(() => assertNotSoloLinkedMail(entries, ORG, {work: 'r/work-a', execution: 'r/exec-1'}));
  // 보내는 쪽이 solo인 연결 우편도 거절한다(받는 쪽이 조직 역할이어도). 연결이 없으면 그대로다.
  assert.throws(() => assertNotSoloLinkedMail(entries, ORG, {work: 'r/work-a', by: SOLO}),
    refused(/^자유 세션\(solo\) memo-free는 업무·실행에 연결한 우편\(--work·--execution\)을 보낼 수 없다 — 연결 없이 kadan mail .+ <본문>으로 보내라$/u));
  assert.throws(() => assertNotSoloLinkedMail(entries, ORG, {execution: 'r/exec-1', by: SOLO}), refused(/memo-free는 업무·실행에 연결한 우편/u));
  assert.doesNotThrow(() => assertNotSoloLinkedMail(entries, ORG, {by: SOLO}));
  assert.doesNotThrow(() => assertNotSoloLinkedMail(entries, ORG, {work: 'r/work-a', by: ORG}));
  assert.doesNotThrow(() => assertNotSoloLinkedMail(entries, ORG, {work: 'r/work-a', by: '사람'}));
  assert.doesNotThrow(() => assertNotSoloAssignee({entries, role: ORG, what: '카드를 배정할'}));
  assert.doesNotThrow(() => assertNotSoloAssignee({entries, role: undefined, what: '카드를 배정할'}));
});

// ---- take 차단 ----
const A = '0197aaaa-1111-4222-8333-444455556666', B = '0197bbbb-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort="low"';
const rollout = id => `/h/.codex/sessions/2026/11/10/rollout-2026-11-10T01-02-03-${id}.jsonl`;
const lock = id => `/h/.codex/thread-writer-locks/${id}.lock`;

test('solo 창 안의 take·adopt·promote는 거절하고, 부른 쪽이 solo가 아니면 걸리지 않는다', () => {
  const entries = [start(SOLO, 'solo'), start(ORG, 'worker')];
  assert.match(soloTakeInsideRefusal(entries, SOLO), /안에서는 kadan take\(adopt·promote\)를 쓸 수 없다/u);
  assert.equal(soloTakeInsideRefusal(entries, ORG), null);
  assert.equal(soloTakeInsideRefusal(entries, undefined), null);
  assert.equal(soloTakeInsideRefusal(entries, ''), null);
});

// 살아 있는 solo 하나가 held 파일을 열고 있는 상황에서 밖에서 대화 번호 requested를 준 take.
function outside({held, requested = A, harness = 'codex', alive = true, profile = 'solo', cmd = CODEX, floorName = 'tmux',
  extra = [], paneOk = true, processArgs = cmd} = {}) {
  const calls = [];
  const lookup = {
    paneInfo: () => { calls.push('paneInfo'); return {panePid: paneOk ? '100' : '999', location: 'kadan-x:@1.%1'}; },
    processTree: () => { calls.push('processTree'); return [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: processArgs}]; },
    openFiles: () => { calls.push('openFiles'); return held; },
    processStartedAt: () => 1000, readJson: () => ({}),
  };
  const entries = [start(SOLO, profile, {cmd}), ...extra];
  const message = soloTakeOutsideRefusal({entries, conversation: {harness, id: requested}, alive: () => alive,
    sessionName: role => `kadan-${role}`, floorName, readSettings: () => settingsWith(), lookup});
  return {message, calls};
}

test('밖에서 --resume으로 준 대화: 살아 있는 solo와의 대조 네 줄', () => {
  // (a) 확정 + 같은 번호 → 거절
  assert.match(outside({held: [rollout(A), lock(A)]}).message, /살아 있는 자유 세션\(solo\) memo-free의 대화다/u);
  // (b) 확정 + 다른 번호 → 통과(일반 대화)
  assert.equal(outside({held: [rollout(B), lock(B)]}).message, null);
  // (d) 미확정 + 본 흔적에 요청 번호: 대화 기록은 요청 번호·잠금은 다른 번호
  assert.match(outside({held: [rollout(A), lock(B)]}).message, /하나로 확정하지 못했다/u);
  // (d) 대화 파일 없이 보조 흔적(잠금)만 요청 번호
  assert.match(outside({held: [lock(A)]}).message, /하나로 확정하지 못했다/u);
  // (d) 대화 기록은 다른 번호·잠금이 요청 번호
  assert.match(outside({held: [rollout(B), lock(A)]}).message, /하나로 확정하지 못했다/u);
  // (c) 미확정 + 요청 번호가 없는 충돌 → 통과
  const C = '0197cccc-1111-4222-8333-444455556666';
  assert.equal(outside({held: [rollout(B), lock(C)]}).message, null);
  // (c) 흔적이 없는 첫 입력 전 solo → 통과
  assert.equal(outside({held: []}).message, null);
  assert.equal(outside({held: ['/h/.codex/log/x.log']}).message, null);
});

test('밖에서 --resume 대조: 모델을 생략했거나 env로 시작하는 --cmd의 solo도 빠지지 않는다(1차 검수 재현)', () => {
  const same = [rollout(A), lock(A)];
  for (const [name, cmd, processArgs] of [
    ['모델 생략', 'codex', 'codex'],
    ['모델 생략 + 다른 옵션', 'codex -p lite', 'codex -p lite'],
    ['env 앞붙임', 'env FOO=1 codex --model gpt-6-sol', 'codex --model gpt-6-sol'],
    ['env -u + 변수', 'env -u BAR FOO=1 codex', 'codex'],
    ['변수 앞붙임', 'FOO=1 codex', 'codex'],
    ['경로로 적은 실행기', '/opt/bin/codex', '/opt/bin/codex'],
  ]) {
    const r = outside({held: same, cmd, processArgs});
    assert.match(r.message ?? '', /살아 있는 자유 세션\(solo\) memo-free의 대화다/u, name);
    assert.ok(r.calls.includes('openFiles'), `${name}: 그 solo의 흔적을 조회했다`);
    // 다른 번호면 지금처럼 통과한다.
    assert.equal(outside({held: [rollout(B), lock(B)], cmd, processArgs}).message, null, `${name}: 다른 대화는 통과`);
  }
  // 실행기를 읽을 수 없는 명령(실행기가 아님)은 요청 번호와 이어 줄 근거가 없어 조회하지 않는다.
  const shell = outside({held: same, cmd: 'sh', processArgs: 'sh'});
  assert.equal(shell.message, null);
  assert.deepEqual(shell.calls, []);
});

test('밖에서 --resume 대조의 범위: 꺼진 solo·다른 실행기·solo 아닌 역할·tmux 아닌 바닥은 조회하지 않는다', () => {
  for (const [name, options] of [
    ['꺼진 세션', {alive: false}],
    ['원장상 꺼진 solo', {extra: [{kind: 'stop', role: SOLO, session: `kadan-${SOLO}`}]}],
    ['다른 실행기의 대화', {harness: 'claude'}],
    ['작업자', {profile: 'worker'}],
    ['tmux가 아닌 바닥', {floorName: 'herdr'}],
  ]) {
    const r = outside({held: [rollout(A), lock(A)], ...options});
    assert.equal(r.message, null, name);
    assert.deepEqual(r.calls, [], `${name}: 프로세스 조회 없음`);
  }
  // pane을 읽지 못한 solo(시작 기록과 pane PID가 다름)는 요청 번호와 이어 줄 근거가 없어 통과한다.
  assert.equal(outside({held: [rollout(A)], paneOk: false}).message, null);
});

test('대조용 조회와 판정표: 확정·미확정(본 번호 묶음)·읽지 못함', () => {
  const spec = settingsWith().runners.codex.conversation;
  const deps = held => ({paneInfo: () => ({panePid: '100', location: 'x'}),
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: CODEX}], openFiles: () => held});
  const trace = held => paneConversationTrace({session: 'kadan-x', start: {panePid: '100'}, harness: 'codex', model: 'gpt-6-sol', spec, deps: deps(held)});
  assert.deepEqual(trace([rollout(A), lock(A)]), {state: 'confirmed', id: A});
  assert.deepEqual(trace([rollout(A), lock(B)]), {state: 'undetermined', seen: [A, B]});
  assert.deepEqual(trace([lock(A)]), {state: 'undetermined', seen: [A]});
  assert.deepEqual(trace([]), {state: 'undetermined', seen: []});
  assert.deepEqual(paneConversationTrace({session: 'kadan-x', start: {panePid: '7'}, harness: 'codex', model: 'gpt-6-sol', spec, deps: deps([])}),
    {state: 'unreadable', reason: 'pane-changed'});
  assert.equal(paneConversationTrace({session: 'kadan-x', start: {panePid: '100'}, harness: 'codex', model: 'gpt-6-sol', spec: undefined, deps: deps([])}).state,
    'unreadable');
  const verdict = t => soloTakeConflict({role: SOLO, harness: 'codex', requested: A, trace: t});
  assert.match(verdict({state: 'confirmed', id: A}), /복제하지 않는다/u);
  assert.equal(verdict({state: 'confirmed', id: B}), null);
  assert.match(verdict({state: 'undetermined', seen: [B, A]}), /확정될 때까지 보류/u);
  assert.equal(verdict({state: 'undetermined', seen: [B]}), null);
  assert.equal(verdict({state: 'undetermined', seen: []}), null);
  assert.equal(verdict({state: 'unreadable', reason: 'no-executor'}), null);
});
