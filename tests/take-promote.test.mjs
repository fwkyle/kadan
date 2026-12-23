// 자유 세션(solo) PR 4 — solo → 감독·슈퍼감독 승격(kadan take / kadan take --from <solo역할>).
// 원본 고정 다섯 값, 인수 뒤 끄기 직전 재대조, 쉬는지 확인(claude·codex 화면 표본), 결과 셋, 시작 전 거절을 본다.
// 실행기·모델·역할 이름은 모두 가짜다. 프로세스 조회와 화면은 주입한 값만 쓴다(실제 대화를 복제해 띄우지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {ADOPT_USAGE, adoptPrompt, runAdopt} from '../src/adopt.mjs';
import {TAKE_FLAGS, TAKE_USAGE, planTake, resolveTake} from '../src/take-plan.mjs';
import {PROMOTE_HARNESSES, fixSoloSource, promoteInherit, promoteModel, promoteRequest, soloSourceRecheck, soloUnreadCount, stopPromotedSolo}
  from '../src/solo-promote.mjs';
import {checkLaunchPermissions} from '../src/adopt-process.mjs';
import {soloTakeConflict} from '../src/solo-guard.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {confirmIdleScreen} from '../src/commands/restart.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';
import {asSettings} from './helpers/start-as-fixture.mjs';

const SOLO = 'memo-free', OTHER = 'memo-free-2', LEAD = 'sample-repo-감독', CWD = '/w/sample-repo';
const A = '0197aaaa-1111-4222-8333-444455556666', B = '0197bbbb-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-t-sol -c model_reasoning_effort="high"';
const rollout = id => `/h/.codex/sessions/2026/11/10/rollout-2026-11-10T01-02-03-${id}.jsonl`;
const lock = id => `/h/.codex/thread-writer-locks/${id}.lock`;
const sessionName = role => `kadan-${role}`;
const soloStart = (extra = {}) => ({kind: 'start', floor: 'tmux', role: SOLO, session: sessionName(SOLO), panePid: '100',
  cwd: CWD, cmd: CODEX, roleProfile: 'solo', outputLog: '/h/out/gen-1/output.log', ...extra});
const usage = (fn, pattern) => assert.throws(fn, error => error.code === ADOPT_USAGE && pattern.test(error.message), String(pattern));

// 화면 표본(tests/watch-status-line.test.mjs와 같은 꼴): claude·codex의 쉬는 화면, 작업 중, 백그라운드 작업 표시.
const claudeIdle = ['✻ Cogitated for 3m 44s · done 1:16 PM', '',
  '────────────────────────────────────────', '❯ ', '────────────────────────────────────────',
  '  ~/Dev/sample[main]                                          ✔ Update installed',
  '  Opus 5.5 | effort:high | 0h 48m left | ctx:20%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents'].join('\n');
const claudeWorking = ['  Bash(cd ~/Dev/<repo>; sleep 4; <명령>)', '  ⎿  Running… (4s)', '     (ctrl+b ctrl+b (twice) to run in background)', '',
  '✻ Grooving… (12s · ↓ 1.7k tokens)', '',
  '────────────────────────────────────────', '❯ ', '────────────────────────────────────────',
  '  ~/Dev/<repo>[main]                                          ✔ Update installed',
  '  Opus 5.5 | effort:high | 2h 33m left | ctx:76%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents'].join('\n');
const claudeBackground = claudeIdle.replace('✻ Cogitated for 3m 44s · done 1:16 PM', '✻ Churned for 6m 29s · done 10:59 AM · 2 shells still running');
const codexIdle = ['────────────────────────────────────────', '', '› Ask Codex to do anything', '',
  '  gpt-6-astra medium · ~/Dev/sample · main · Context 63% used · 258K window'].join('\n');
const codexWorking = ['• Working (2m 13s • esc to interrupt)', '', '', '› Ask Codex to do anything', '',
  '  gpt-6-astra medium · ~/Dev/sample · main · Context 15% used · 996K window'].join('\n');
const codexBackground = ['─ Worked for 17m 42s ─────────────────', '', '  2 background terminals running · /ps to view · /stop to close', '', '',
  '› Ask Codex to do anything', '', '  gpt-6-astra medium · ~/Dev/sample · main · Context 63% used · 258K window'].join('\n');

// 살아 있는 solo 하나의 세계: pane PID 100, 그 아래 codex 본체 150이 held 파일을 열고 있다.
function world({held = [rollout(A), lock(A)], entries = [soloStart()], alive = true, pid = '100', paneOk = true, floorName = 'tmux',
  processArgs = CODEX, screen = codexIdle, humanIdle = true, settings = asSettings()} = {}) {
  const calls = [];
  const lookup = {
    paneInfo: () => ({panePid: paneOk ? '100' : '999', location: 'kadan-x:@1.%1'}),
    processTree: () => [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: processArgs}],
    openFiles: () => held, processStartedAt: () => 1000, readJson: () => ({}),
  };
  const floor = {name: floorName, alive: () => alive, pid: () => pid, read: () => screen, stop: session => calls.push(`stop:${session}`),
    assertHumanIdle: () => { if (!humanIdle) throw Object.assign(new Error('최근 입력'), {code: 'KADAN_HUMAN_ACTIVE'}); }};
  const fix = (extra = {}) => fixSoloSource({role: SOLO, entries, floor, sessionName, readSettings: () => settings, lookup,
    cwd: CWD, env: {}, realpath: p => p, ...extra});
  return {calls, lookup, floor, fix, entries, settings};
}

test('옵션: --from을 받고, 원본을 두 가지로 가리키거나 solo 안에서 남을 가리키면 시작 전 거절', () => {
  assert.ok(TAKE_FLAGS.includes('from'));
  assert.match(TAKE_USAGE, /--from <solo역할>/u);
  const plan = {action: 'start', root: CWD, role: 'sample-repo-슈퍼감독'};
  assert.equal(planTake({flags: {from: SOLO}, plan}).profile, 'super', '--from은 take가 받는 옵션이다');
  const entries = [soloStart(), {kind: 'start', role: LEAD, session: sessionName(LEAD), roleProfile: 'conductor', cmd: CODEX}];
  const ask = (flags, caller) => promoteRequest({flags, caller, entries});
  assert.equal(ask({}, undefined), null, '평소의 take');
  assert.equal(ask({resume: A, harness: 'codex'}, LEAD), null, '감독 안에서 부른 평소의 take');
  assert.deepEqual(ask({}, SOLO), {role: SOLO, inside: true}, 'solo 창 안: --from 없이 자기 자신');
  assert.deepEqual(ask({from: SOLO}, SOLO), {role: SOLO, inside: true});
  assert.deepEqual(ask({from: SOLO}, undefined), {role: SOLO, inside: false}, '사람 터미널');
  assert.deepEqual(ask({from: SOLO}, LEAD), {role: SOLO, inside: false}, '다른 역할(비서·감독)');
  usage(() => ask({from: OTHER}, SOLO), /안에서는 자기 자신만 승격한다/u);
  usage(() => ask({resume: A}, SOLO), /--resume로 다른 대화를 함께 가리킬 수 없다/u);
  usage(() => ask({harness: 'codex'}, SOLO), /--harness로 다른 대화를 함께 가리킬 수 없다/u);
  usage(() => ask({from: SOLO, resume: A}, undefined), /--from과 --resume를 같이 줄 수 없다/u);
  usage(() => ask({from: SOLO, harness: 'codex'}, undefined), /--from과 --harness를 같이 줄 수 없다/u);
  usage(() => ask({from: SOLO, resume: A, harness: 'codex'}, undefined), /--resume·--harness/u);
  for (const bad of [true, '', ' ', ['a', 'b'], 'a b', '-x-']) usage(() => ask({from: bad}, undefined), /--from에는 승격할 자유 세션\(solo\) 역할 이름 하나/u);
});

test('원본 고정: 다섯 값(역할·세션, 시작 기록 지문, pane PID, 프로필 solo, 대화)과 원본 명령의 모델·강도', () => {
  const w = world();
  const fixed = w.fix();
  assert.deepEqual(fixed.soloSource, {role: SOLO, session: sessionName(SOLO), startDigest: startDigest(soloStart()), panePid: '100',
    roleProfile: 'solo', conversation: {harness: 'codex', id: A}});
  assert.deepEqual([fixed.model, fixed.effort, fixed.executorPid], ['gpt-t-sol', 'high', '150']);
  assert.deepEqual(PROMOTE_HARNESSES, ['claude', 'codex']);
  // 살아 있는 세션을 다시 연 기록(명령 없음, 같은 PID)이 뒤에 있어도 그 세대를 띄운 시작 기록의 지문을 쓴다.
  const reopened = world({entries: [soloStart(), {kind: 'start', role: SOLO, session: sessionName(SOLO), panePid: '100', cwd: '/elsewhere', roleProfile: 'solo'}]});
  assert.equal(reopened.fix().soloSource.startDigest, startDigest(soloStart()));
  // solo 창 안: 환경변수의 대화 번호가 있으면 pane이 연 번호와 같아야 한다.
  assert.equal(world().fix({inside: true, env: {CODEX_THREAD_ID: A}}).soloSource.conversation.id, A);
  assert.equal(world().fix({inside: true, env: {}}).soloSource.conversation.id, A, '환경변수가 없으면 pane의 번호만으로');
  usage(() => world().fix({inside: true, env: {CODEX_THREAD_ID: B}}), /이 창이 밝힌 대화.*다르다/u);
});

test('원본 고정 거절: 카단 역할 아님·꺼짐·solo 아님·바닥·PID·실행기(agy·omo·devin·셸)·기준 폴더·대화 미확정', () => {
  usage(() => world({entries: []}).fix(), /카단이 띄운 역할이 아니다/u);
  usage(() => world({alive: false}).fix(), /살아 있지 않다.*kadan wake memo-free/u);
  usage(() => world({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}]}).fix(), /시작 기록을 확인하지 못했다/u);
  for (const profile of ['conductor', 'worker', 'super', undefined])
    usage(() => world({entries: [soloStart({roleProfile: profile})]}).fix(), /자유 세션\(solo\)이 아니다.*감독 교대는 kadan refresh·kadan swap을 쓰세요/u);
  usage(() => world({floorName: 'herdr'}).fix(), /tmux 바닥에서만/u);
  usage(() => world({pid: '777'}).fix(), /pane PID가 시작 기록과 다르다/u);
  usage(() => world({entries: [soloStart({cmd: 'agy --model gem-t-high'})]}).fix(), /agy는 대화 복제가 없어.*kadan stop memo-free.*--harness agy/u);
  for (const cmd of ['omo --model omo-t-a', 'devin --model d-1', 'sh'])
    usage(() => world({entries: [soloStart({cmd})]}).fix(), /자동 승격을 지원하지 않는다 — claude·codex만/u);
  // 기준 폴더: 부른 폴더와 원본을 띄운 폴더가 실제 경로로 달라도, 확인할 수 없어도 거절하고 원본 폴더를 알려 준다.
  usage(() => world().fix({cwd: '/w/other'}), /띄운 폴더와 다르거나 확인할 수 없다 — \/w\/sample-repo 에서 다시 쳐라/u);
  usage(() => world().fix({realpath: () => { throw new Error('ENOENT'); }}), /띄운 폴더와 다르거나 확인할 수 없다/u);
  usage(() => world({entries: [soloStart({cwd: undefined})]}).fix(), /\(기록 없음\) 에서 다시 쳐라/u);
  assert.equal(world().fix({cwd: '/link/sample-repo', realpath: p => p.replace('/link/', '/w/')}).soloSource.role, SOLO, '심볼릭 링크는 실제 경로로 같으면 통과');
  // 대화가 하나로 확정되기 전에는 --from으로 와도 승격하지 않는다(충돌 표본·대화 파일 없음·pane 못 읽음).
  usage(() => world({held: [rollout(A), lock(B)]}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({held: [lock(A)]}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({held: []}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({paneOk: false}).fix(), /하나로 확정하지 못했다\(pane-changed\)/u);
  usage(() => world({settings: null}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world().fix({readSettings: () => { throw new Error('깨짐'); }}), /실행 모델 설정을 읽지 못해/u);
});

test('도착 자리 모델: 원본 명령의 모델·강도가 기본, 도착 역할의 차단·등록·강도를 검사한다', () => {
  const settings = asSettings();
  const source = cmd => world({entries: [soloStart({cmd})], processArgs: cmd, settings}).fix();
  const model = (flags, from, extra = {}) => promoteModel({flags, source: from, profile: 'conductor', readSettings: () => settings,
    fallback: () => { throw new Error('기본값을 읽으면 안 됨'); }, ...extra});
  assert.deepEqual(model({}, source(CODEX)), {model: 'gpt-t-sol', effort: 'high'});
  assert.deepEqual(model({effort: 'low'}, source(CODEX)), {model: 'gpt-t-sol', effort: 'low'});
  assert.deepEqual(model({model: 'gpt-t-astra'}, source(CODEX)), {model: 'gpt-t-astra', effort: undefined}, '직접 준 모델에는 원본 강도를 잇지 않는다');
  // 원본 모델이 도착 역할에서 막혀 있으면 거절한다(직접 준 --model도 같다).
  usage(() => model({}, source('codex --model gpt-t-blocked -c model_reasoning_effort="high"')), /conductor 자리에서 막힌 모델이다: gpt-t-blocked\(시험 차단\)/u);
  usage(() => model({model: 'gpt-t-blocked'}, source(CODEX)), /막힌 모델이다/u);
  usage(() => model({model: 'gpt-t-unknown'}, source(CODEX)), /codex에서 고를 수 없는 모델: gpt-t-unknown/u);
  usage(() => model({effort: 'ultra'}, source(CODEX)), /지원하지 않는 강도: ultra/u);
  // 검수자만 막은 모델은 감독 자리에서 막히지 않는다.
  assert.equal(model({model: 'gpt-t-revblock', effort: 'high'}, source(CODEX)).model, 'gpt-t-revblock');
  // 원본 명령에 모델이 없으면 기존 take의 설정 기본값으로 내려간다.
  const bare = source('codex');
  assert.equal(bare.model, undefined);
  assert.deepEqual(model({}, bare, {fallback: () => ({model: 'gpt-t-astra', effort: 'medium'})}), {model: 'gpt-t-astra', effort: 'medium'});
  // 실행 모델 설정이 없으면 검사할 표가 없다. 읽다 실패하면 차단을 확인할 수 없어 거절한다.
  assert.deepEqual(model({}, source(CODEX), {readSettings: () => null}), {model: 'gpt-t-sol', effort: 'high'});
  usage(() => model({}, source(CODEX), {readSettings: () => { throw new Error('깨짐'); }}), /도착 역할의 차단을 확인할 수 없어/u);
});

test('resolveTake: 승격이면 대화는 원본 solo의 pane에서, 이름·상위는 take의 자동 결정 그대로', () => {
  const w = world();
  const plan = {action: 'attach', root: CWD, role: 'sample-repo-슈퍼감독', target: {role: '내-슈퍼', session: 'kadan-내-슈퍼', cwd: CWD}};
  const resolved = resolveTake({argv: [], flags: {from: SOLO}, plan, entries: w.entries, alive: () => false, sessionName,
    env: {}, detect: () => { throw new Error('감지를 쓰면 안 됨'); }, readSettings: () => w.settings,
    promote: {fix: w.fix, model: options => promoteModel({flags: {from: SOLO}, readSettings: () => w.settings, ...options})}});
  assert.deepEqual([resolved.role, resolved.flags.profile, resolved.flags.parent], ['sample-repo-감독', 'conductor', '내-슈퍼'], '부른 쪽을 상위로 삼지 않는다');
  assert.deepEqual(resolved.conversation, {harness: 'codex', id: A});
  assert.deepEqual([resolved.flags.model, resolved.flags.effort], ['gpt-t-sol', 'high']);
  assert.equal(resolved.source.soloSource.role, SOLO);
  // 옵션 오류는 원본을 고정하기(프로세스 조회) 전에 난다.
  usage(() => resolveTake({flags: {from: SOLO, bogus: true}, plan, promote: {fix: () => { throw new Error('조회하면 안 됨'); }}}), /쓸 수 없는 옵션: --bogus/u);
});

test('밖에서 --resume으로 살아 있는 solo의 대화를 주면 계속 거절하고 --from 승격 길을 안내한다', () => {
  const verdict = trace => soloTakeConflict({role: SOLO, harness: 'codex', requested: A, trace});
  assert.match(verdict({state: 'confirmed', id: A}), /복제하지 않는다.*kadan take --from memo-free을 쓰세요/u);
  assert.match(verdict({state: 'undetermined', seen: [B, A]}), /확정될 때까지 보류.*kadan take --from memo-free을 쓰세요\(대화가 하나로 확정된 뒤에만 된다\)/u);
  assert.equal(verdict({state: 'confirmed', id: B}), null);
  assert.equal(verdict({state: 'undetermined', seen: []}), null);
});

test('첫 안내·출력: 원래 창이 언제 꺼지는지 한 줄, 옛 이름 앞 미확인 우편은 건수만 알린다', () => {
  assert.match(adoptPrompt(LEAD, '@user', 'conductor', 'codex', SOLO), /원래 창 'memo-free'은 쉬고 있음이 확인된 경우에만 인수 확인 뒤 꺼집니다\.$/u);
  assert.doesNotMatch(adoptPrompt(LEAD, '@user', 'conductor', 'codex'), /원래 창/u, '평소의 take 안내는 그대로');
  const run = promotion => {
    const lines = [], prepared = [];
    const out = runAdopt({role: LEAD, flags: {model: 'gpt-t-sol', profile: 'conductor', parent: '@user', 'no-prompt': true}, env: {},
      floor: {alive: () => false, read: () => '› '}, sessionName, detect: () => ({harness: 'codex', id: A}), log: line => lines.push(line),
      start: () => {}, promotion,
      inherit: conversation => ({conversation, permissions: {args: []}, source: null, soloSource: {role: SOLO}}),
      prepare: options => { prepared.push(options); return {id: 'adopt-1', instruction: '인수 안내'}; }});
    return {out, lines: lines.join('\n'), prepared};
  };
  const promoted = run({role: SOLO, unread: 2});
  assert.equal(promoted.out.status, 'awaiting-acceptance');
  assert.deepEqual(promoted.prepared[0].soloSource, {role: SOLO}, '인수 요청에 원본 값이 넘어간다');
  assert.equal(promoted.prepared[0].source, null, '로티 탭 직접 닫기 경로는 쓰지 않는다');
  assert.match(promoted.lines, /원래 창 memo-free이 쉬고 있음이 확인될 때에만 그 창을 끕니다/u);
  assert.match(promoted.lines, /옛 이름 memo-free 앞 미확인 우편 2통은 새 감독으로 옮기지 않습니다/u);
  assert.doesNotMatch(run({role: SOLO, unread: 0}).lines, /미확인 우편/u);
  assert.match(run(null).lines, /새 감독의 확인 전에는 원본 탭을 닫지 않습니다/u);
  assert.equal(soloUnreadCount([], SOLO), 0);
  assert.equal(soloUnreadCount([{broken: true}], SOLO), 0, '읽지 못하면 안내만 빠진다');
});

test('권한 물려받기: 원본 대화 기록의 권한을 잇고, 사람이 넣은 --settings·도구 제한 옵션이 있는 solo는 --from으로 와도 거절', () => {
  const source = world().fix();
  const claude = {harness: 'claude', id: 'c-1'};
  const permissions = {args: ['--permission-mode', 'bypassPermissions'], sessionId: 'c-1', lastUser: 'u'};
  const inherit = (extra = {}) => promoteInherit({conversation: claude, source, cwd: CWD, locate: () => '/c-1.jsonl',
    readPermissions: () => permissions, checkLaunch: () => {}, ...extra});
  assert.deepEqual(inherit(), {conversation: {...claude, cwd: CWD, file: '/c-1.jsonl'}, permissions, source: null, soloSource: source.soloSource});
  // 실행 권한 옵션은 고정한 pane의 본체 프로세스(150)로 본다. 프로세스를 못 찾아 건너뛰는 길이 없다.
  const seen = [];
  const ps = args => ai => checkLaunchPermissions(ai, (command, argv) => { seen.push(argv[argv.indexOf('-p') + 1]); return {status: 0, stdout: args}; });
  assert.doesNotThrow(() => inherit({checkLaunch: ps('claude --model claude-t-opus --dangerously-skip-permissions')}));
  for (const args of ['claude --model m --settings /x/s.json', 'claude --model m --disallowed-tools Bash', 'claude --model m --add-dir /y'])
    usage(() => inherit({checkLaunch: ps(args)}), /원본에 별도 도구·설정 권한 옵션이 있습니다/u);
  assert.deepEqual([...new Set(seen)], ['150']);
  usage(() => inherit({checkLaunch: ai => checkLaunchPermissions(ai, () => ({status: 1, stdout: ''}))}), /원본 실행 권한 옵션을 확인하지 못했습니다/u);
  usage(() => inherit({readPermissions: () => ({...permissions, sessionId: 'other'})}), /현재 권한 기록을 확인하지 못했습니다/u);
  usage(() => inherit({locate: () => { throw new Error('대화 기록 없음'); }}), /대화 기록 없음/u);
  // codex는 실행 인자 검사가 없다(평소의 take와 같다). 권한은 대화 기록에서 읽는다.
  const codex = promoteInherit({conversation: {harness: 'codex', id: A}, source, cwd: CWD, locate: () => '/r.jsonl',
    readPermissions: () => ({args: ['--sandbox', 'workspace-write']}), checkLaunch: () => { throw new Error('부르면 안 됨'); }});
  assert.deepEqual(codex.permissions.args, ['--sandbox', 'workspace-write']);
});

// 끄기 직전 재대조만 따로: 요청 때 적어 둔 값(fixed)과 지금(now)을 맞춰 본다.
function recheck(now = {}, fixedWorld = world()) {
  const soloSource = fixedWorld.fix().soloSource;
  const current = world(now);
  return () => soloSourceRecheck({soloSource, floor: current.floor, read: () => current.entries,
    readSettings: () => current.settings, lookup: current.lookup, confirmIdle: confirmIdleScreen})();
}

test('끄기 직전 재대조: 세대·프로필·PID·대화 가운데 하나라도 다르면 던진다(끄지 않는다)', () => {
  assert.doesNotThrow(recheck());
  // 같은 이름으로 다른 세대가 떴다(시작 기록이 다르다). PID까지 같아도 지문이 다르다.
  assert.throws(recheck({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}, soloStart({outputLog: '/h/out/gen-2/output.log'})]}),
    /요청 때와 다른 세대/u);
  assert.throws(recheck({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}]}), /요청 때와 다른 세대/u, '꺼진 것으로 기록됨');
  assert.throws(recheck({entries: []}), /요청 때와 다른 세대/u);
  assert.throws(recheck({pid: '777'}), /pane PID가 요청 때와 다름/u);
  assert.throws(recheck({held: [rollout(B), lock(B)]}), /연 대화가 요청 때와 다름/u);
  assert.throws(recheck({held: [rollout(A), lock(B)]}), /연 대화를 확인하지 못함/u);
  assert.throws(recheck({held: []}), /연 대화를 확인하지 못함/u);
  assert.throws(recheck({paneOk: false}), /연 대화를 확인하지 못함/u);
  // 프로필: 지문이 같으면 프로필도 같다(시작 기록에 들어 있다). 지문 대조를 지난 기록의 프로필이 solo가 아니면 그것만으로 던진다.
  const lead = world({entries: [soloStart({roleProfile: 'conductor'})]});
  const forged = {...world().fix().soloSource, startDigest: startDigest(soloStart({roleProfile: 'conductor'}))};
  assert.throws(() => soloSourceRecheck({soloSource: forged, floor: lead.floor, read: () => lead.entries, readSettings: () => lead.settings,
    lookup: lead.lookup, confirmIdle: confirmIdleScreen})(),
    /프로필이 자유 세션\(solo\)이 아님/u);
});

test('쉬는지 확인: claude·codex 화면 표본 — 쉬는 화면만 통과, 작업 중·입력 중·판정 불가·백그라운드 표시는 던진다', () => {
  for (const [name, screen] of [['claude', claudeIdle], ['codex', codexIdle]]) assert.doesNotThrow(recheck({screen}), `${name} 쉬는 화면`);
  for (const [name, screen] of [['claude', claudeWorking], ['codex', codexWorking]]) assert.throws(recheck({screen}), /working: 응답 생성 중/u, `${name} 작업 중`);
  for (const [name, screen] of [['claude', claudeIdle], ['codex', codexIdle]])
    assert.throws(recheck({screen, humanIdle: false}), /입력 중: 사람이 최근 입력함/u, `${name} 사람 입력 중`);
  for (const [name, screen] of [['claude', claudeBackground], ['codex', codexBackground]])
    assert.throws(recheck({screen}), /백그라운드 작업 표시가 있음/u, `${name} 백그라운드 작업 표시`);
  for (const [name, screen] of [['화면 읽기 실패', null], ['화면 객체', {text: codexIdle}], ['빈 화면', ''], ['입력 줄 없는 글', '그냥 글\n한 줄 더']])
    assert.throws(recheck({screen}), /판정 불가/u, name);
  // 사람 입력 확인을 할 수 없는 바닥도 판정 불가다.
  const noCheck = world();
  delete noCheck.floor.assertHumanIdle;
  assert.throws(() => soloSourceRecheck({soloSource: world().fix().soloSource, floor: noCheck.floor, read: () => noCheck.entries,
    readSettings: () => noCheck.settings, lookup: noCheck.lookup, confirmIdle: confirmIdleScreen})(), /판정 불가: 사람 입력 확인 불가/u);
});

// 인수 뒤 원본 정리의 결과 셋. stop은 끄기 함수 자리의 가짜다: 넘겨받은 beforeStop을 부르고, 던지면 끄지 않고 거절을 돌려준다(stopRole과 같은 꼴).
function cleanup({now = {}, outcome = {ok: true, windowIncomplete: false}} = {}) {
  const fixed = world().fix().soloSource;
  const current = world(now);
  const seen = [];
  const stop = options => {
    seen.push(options);
    try { options.beforeStop(); } catch (error) { return {ok: false, code: 1, message: error.message}; }
    current.floor.stop(options.session);
    return typeof outcome === 'function' ? outcome() : outcome;
  };
  const result = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: fixed}, floor: current.floor, stop,
    confirmIdle: confirmIdleScreen, read: () => current.entries, readSettings: () => current.settings, lookup: current.lookup});
  return {result, seen, stops: current.calls};
}

test('결과 셋: 원본 꺼짐 / 원본 남김(이유) / 세션은 꺼졌고 정리 미완료', () => {
  const stopped = cleanup();
  assert.deepEqual(stopped.result, {source: 'solo-stopped', soloRole: SOLO, message: '감독 sample-repo-감독이 이어받았고 원래 창은 닫았습니다'});
  assert.deepEqual(stopped.stops, [`stop:${sessionName(SOLO)}`]);
  assert.deepEqual([stopped.seen[0].role, stopped.seen[0].session, stopped.seen[0].selfStop], [SOLO, sessionName(SOLO), undefined], '자기 세션 넘기기는 쓰지 않는다');
  // 재대조가 던진 모든 경우: 끄지 않고 이유를 담아 남긴다.
  for (const [name, now, reason] of [
    ['세대 바뀜', {entries: [soloStart({outputLog: '/h/out/gen-2/output.log'})]}, /요청 때와 다른 세대/u],
    ['PID 바뀜', {pid: '777'}, /pane PID가 요청 때와 다름/u],
    ['대화 바뀜', {held: [rollout(B), lock(B)]}, /연 대화가 요청 때와 다름/u],
    ['claude 작업 중', {screen: claudeWorking}, /working: 응답 생성 중/u],
    ['codex 작업 중', {screen: codexWorking}, /working: 응답 생성 중/u],
    ['사람 입력 중', {humanIdle: false}, /입력 중/u],
    ['판정 불가', {screen: null}, /판정 불가/u],
    ['claude 백그라운드 표시', {screen: claudeBackground}, /백그라운드 작업 표시가 있음/u],
    ['codex 백그라운드 표시', {screen: codexBackground}, /백그라운드 작업 표시가 있음/u],
  ]) {
    const kept = cleanup({now});
    assert.equal(kept.result.source, 'solo-retained', name);
    assert.match(kept.result.reason, reason, name);
    assert.match(kept.result.message, /^감독 sample-repo-감독이 이어받았습니다\. 원래 창 memo-free은 그대로 두었습니다\(.+\)\. 확인한 뒤 직접 끄세요$/u, name);
    assert.deepEqual(kept.stops, [], `${name}: 끄지 않았다`);
  }
  // 이미 꺼짐·종료 실패·끄기 함수가 던짐도 남김으로 알린다.
  assert.equal(cleanup({outcome: () => { throw new Error('끄기 오류'); }}).result.reason, '끄기 오류');
  const gone = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: world().fix().soloSource}, floor: world().floor,
    confirmIdle: confirmIdleScreen, lookup: world().lookup, stop: () => ({ok: false, code: 1, message: '세션 없음: kadan-memo-free'})});
  assert.deepEqual([gone.source, gone.reason], ['solo-retained', '세션 없음: kadan-memo-free']);
  // 끄기 함수·확인 함수가 연결되지 않은 호출은 끄지 않고 남긴다(실패 닫힘).
  for (const missing of [{stop: undefined}, {confirmIdle: undefined}, {lookup: undefined}]) {
    const unwired = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: world().fix().soloSource}, floor: world().floor,
      stop: () => { throw new Error('부르면 안 됨'); }, confirmIdle: confirmIdleScreen, lookup: world().lookup, ...missing});
    assert.deepEqual([unwired.source, unwired.reason], ['solo-retained', '원본을 끄는 확인 절차가 연결되지 않음']);
  }
  // 세션은 꺼졌는데 로티 탭 정리가 덜 됨: 탭 정보를 그대로 보존한다.
  const tab = cleanup({outcome: {ok: true, windowIncomplete: true, entry: {rottieTerminalId: 'tab-9', rottieWindowError: 'CLOSE_TIMEOUT'}}});
  assert.deepEqual([tab.result.source, tab.result.rottieTerminalId], ['solo-window-incomplete', 'tab-9']);
  assert.match(tab.result.message, /세션은 꺼졌습니다\. 정리 미완료: 로티 탭 tab-9 — CLOSE_TIMEOUT/u);
  // 세션은 꺼졌는데 종료 기록을 못 남김: "그대로 두었다"고 말하지 않는다.
  const unrecorded = cleanup({outcome: {ok: false, stopped: true, message: '원장 쓰기 실패'}});
  assert.equal(unrecorded.result.source, 'solo-window-incomplete');
  assert.match(unrecorded.result.message, /세션은 꺼졌습니다\. 정리 미완료: 종료 기록 실패 — 원장 쓰기 실패/u);
});

test('실제 끄기 함수(stopRole)와 이어서: 요청 때의 세대만 끄고, 같은 이름의 다른 세대는 끄지 않는다', () => {
  const home = ledgerHome();
  const first = soloStart({role: 'promo-a', session: sessionName('promo-a')});
  appendLedger(first, home);
  const live = world({entries: readLedger(home).filter(entry => entry.session === first.session)});
  const stored = live.entries.at(-1);
  const soloSource = {role: 'promo-a', session: first.session, startDigest: startDigest(stored), panePid: '100', roleProfile: 'solo',
    conversation: {harness: 'codex', id: A}};
  const run = () => stopPromotedSolo({home, request: {role: LEAD, soloSource}, floor: live.floor, stop: stopRole,
    confirmIdle: confirmIdleScreen, readSettings: () => live.settings, lookup: live.lookup});
  // 인수를 기다리는 사이 원본이 꺼지고 같은 이름·같은 PID로 다른 세대가 떴다: 끄기 함수의 "지금 주인" 확인은 통과하지만 재대조가 막는다.
  appendLedger({kind: 'stop', role: 'promo-a', session: first.session}, home);
  appendLedger(soloStart({role: 'promo-a', session: first.session, outputLog: '/h/out/gen-2/output.log'}), home);
  const before = readLedger(home).length;
  const kept = run();
  assert.equal(kept.source, 'solo-retained', JSON.stringify(kept));
  assert.match(kept.reason, /요청 때와 다른 세대/u);
  assert.deepEqual(live.calls, [], '새 세대를 끄지 않았다');
  assert.equal(readLedger(home).length, before, '남길 때는 원장에 아무것도 쓰지 않는다(끄기 함수가 재대조 전에 남기는 기록이 없다)');
  assert.equal(readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === first.session).length, 1, '종료 기록을 더 남기지 않았다');
  // 그 새 세대를 원본으로 고정한 요청이면(지문이 맞으면) 끈다.
  soloSource.startDigest = startDigest(readLedger(home).filter(entry => entry.session === first.session).at(-1));
  const stopped = run();
  assert.equal(stopped.source, 'solo-stopped', JSON.stringify(stopped));
  assert.deepEqual(live.calls, [`stop:${first.session}`]);
  assert.equal(readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === first.session).length, 2);
});
